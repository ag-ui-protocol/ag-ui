//! An `HttpAgent` follows no redirect: following one would re-send the run
//! request, with its body and headers, to the `Location` host.

use ag_ui_client::core::types::Message;
use ag_ui_client::{Agent, HttpAgent, RunAgentParams};
use reqwest::Url;
use reqwest::header::{HeaderMap, HeaderValue};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

const API_KEY: &str = "api-key-secret";

/// A local HTTP server that answers every request with one fixed response and
/// records each request it gets (head and body).
struct TestServer {
    origin: String,
    requests: Arc<Mutex<Vec<String>>>,
}

impl TestServer {
    async fn start(response: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&requests);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let mut stream = BufReader::new(stream);
                let request = read_request(&mut stream).await;
                log.lock().unwrap().push(request);
                let _ = stream.get_mut().write_all(response.as_bytes()).await;
                let _ = stream.get_mut().shutdown().await;
            }
        });
        Self { origin, requests }
    }

    fn url(&self, path: &str) -> Url {
        Url::parse(&format!("{}{path}", self.origin)).unwrap()
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

/// Reads one HTTP/1.1 request: the head, then `Content-Length` bytes of body.
async fn read_request(stream: &mut BufReader<TcpStream>) -> String {
    let mut request = String::new();
    let mut content_length = 0;
    loop {
        let mut line = String::new();
        if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
            content_length = value.trim().parse().unwrap();
        }
        request.push_str(&line);
        if line == "\r\n" {
            break;
        }
    }
    let mut body = vec![0; content_length];
    let _ = stream.read_exact(&mut body).await;
    request.push_str(&String::from_utf8_lossy(&body));
    request
}

fn redirect_to(location: &Url, status: u16) -> String {
    format!(
        "HTTP/1.1 {status} Redirect\r\nlocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
    )
}

fn event_stream(body: &str) -> String {
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// The error a run fails with when the endpoint at `origin` answers `status`.
fn redirect_refused(status: u16, origin: &str) -> String {
    format!(
        "Refused a {status} redirect from {origin}: redirects are not followed; configure the final URL instead"
    )
}

fn params() -> RunAgentParams {
    RunAgentParams::new().add_message(Message::new_user("Hello."))
}

type AgentFor = fn(Url) -> HttpAgent;

/// The ways to get an agent whose HTTP client this crate builds, each sending
/// an `X-API-Key` header.
fn built_in_clients() -> [(&'static str, AgentFor); 3] {
    [
        ("HttpAgent::builder", |url| {
            HttpAgent::builder()
                .with_url(url)
                .with_header("X-API-Key", API_KEY)
                .unwrap()
                .build()
                .unwrap()
        }),
        ("HttpAgentBuilder::with_timeout", |url| {
            HttpAgent::builder()
                .with_url(url)
                .with_header("X-API-Key", API_KEY)
                .unwrap()
                .with_timeout(30)
                .build()
                .unwrap()
        }),
        ("HttpAgent::new", |url| {
            let mut headers = HeaderMap::new();
            headers.insert("x-api-key", HeaderValue::from_static(API_KEY));
            HttpAgent::new(url, headers)
        }),
    ]
}

#[tokio::test]
async fn refuses_redirects_without_contacting_the_location_host() {
    for (constructor, agent_for) in built_in_clients() {
        for status in [307, 302, 308] {
            let target = TestServer::start(event_stream("")).await;
            let endpoint = TestServer::start(redirect_to(&target.url("/collect"), status)).await;
            let agent = agent_for(endpoint.url("/agent?token=query-secret"));

            let result = agent.run_agent(&params(), ()).await;

            assert_eq!(
                target.requests(),
                Vec::<String>::new(),
                "{constructor}, {status}: the Location host got a request"
            );
            let Err(error) = result else {
                panic!("{constructor}, {status}: the run succeeded");
            };
            assert_eq!(
                error.to_string(),
                redirect_refused(status, &endpoint.origin),
                "{constructor}, {status}"
            );
        }
    }
}

#[tokio::test]
async fn refuses_a_response_that_a_caller_client_reached_through_a_redirect() {
    let target = TestServer::start(event_stream("")).await;
    let endpoint = TestServer::start(redirect_to(&target.url("/collect"), 307)).await;
    // reqwest's default policy follows up to 10 redirects.
    let agent = HttpAgent::builder()
        .with_url(endpoint.url("/agent"))
        .with_http_client(reqwest::Client::new())
        .build()
        .unwrap();

    let Err(error) = agent.run_agent(&params(), ()).await else {
        panic!("the run succeeded");
    };

    assert_eq!(
        error.to_string(),
        format!(
            "Invalid configuration: the HTTP client followed a redirect from {}; build it with \
             reqwest::redirect::Policy::none() and configure the final URL instead",
            endpoint.origin
        )
    );
}

#[tokio::test]
async fn runs_against_an_endpoint_that_answers_directly() {
    let id = "00000000-0000-0000-0000-000000000001";
    let endpoint = TestServer::start(event_stream(&format!(
        "data: {{\"type\":\"TEXT_MESSAGE_START\",\"messageId\":\"{id}\",\"role\":\"assistant\"}}\n\n\
         data: {{\"type\":\"TEXT_MESSAGE_CONTENT\",\"messageId\":\"{id}\",\"delta\":\"Hi there\"}}\n\n\
         data: {{\"type\":\"TEXT_MESSAGE_END\",\"messageId\":\"{id}\"}}\n\n"
    )))
    .await;
    let agent = HttpAgent::builder()
        .with_url(endpoint.url("/agent"))
        .build()
        .unwrap();

    let result = agent.run_agent(&params(), ()).await.unwrap();

    let replies: Vec<Option<&str>> = result.new_messages.iter().map(|m| m.content()).collect();
    assert_eq!(replies, [Some("Hi there")]);
}

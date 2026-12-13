// The OpenBot feature card, shared by the introduction page and the OpenBot
// page. Styling lives in style.css under .ob-card (dark surface, the
// CopilotKit pixel texture, a slow CSS-only glisten). No script runs.
//
// OpenBot's name and mark follow OpenBot's own design language (open.bot's
// site header): the orb mark, then "OpenBot™" in Figtree 600 with tight
// tracking. The rest of the card stays in the AG-UI docs' type.
//
// Outbound links carry UTM tags with a distinct utm_content per placement,
// so clicks from each surface can be told apart in analytics.

export const OpenBotCard = ({ variant = "intro" }) => {
  const OPEN_BOT = "https://open.bot";
  const utm = (path, content) =>
    `${OPEN_BOT}${path}?utm_source=ag-ui-docs&utm_medium=referral&utm_campaign=openbot&utm_content=${content}`;

  // Keeps "AG-UI" from breaking at its hyphen on narrow screens.
  const Nb = ({ children }) => <span style={{ whiteSpace: "nowrap" }}>{children}</span>;

  const COPY = {
    intro: {
      tag: "New",
      title: "Run your AG-UI agents in OpenBot",
      body: (
        <>
          An open agent workspace from the team behind <Nb>AG-UI</Nb>. Connect any{" "}
          <Nb>AG-UI</Nb> endpoint as a Bot and put it in front of real users today.
        </>
      ),
      primary: { label: "Learn more", href: "/openbot" },
      cover: "/openbot",
      secondary: { label: "open.bot", href: utm("/", "intro-card") },
    },
    page: {
      tag: "From the team behind AG-UI",
      title: "A meta‑harness for your AG‑UI agents",
      body: (
        <>
          OpenBot runs the agent you already built and gives it what it needs to work for every person and team in a company.
        It speaks <Nb>AG-UI</Nb> end to end.
      </>
      ),
      // No button: the page's own "Explore OpenBot" sits just above the card,
      // so the card is a plain cover link to open.bot.
      cover: utm("/", "openbot-page-hero"),
    },
  };

  // Agent frameworks with AG-UI integrations, shown as the agents a Bot can
  // run. Most logos come from the repo's README set (.github/readme/logos);
  // OpenAI and LangChain's current mark come from @lobehub/icons-static-svg
  // (MIT). All are locked to dark-mode colours: the card is always dark.
  const AGENTS = ["langchain", "crewai", "mastra", "google-adk", "claude-agent-sdk", "openai", "aws-strands", "pydantic-ai"];

  const c = COPY[variant] || COPY.intro;
  const external = (href) => href.startsWith("http");
  return (
    <div className={`ob-card not-prose${c.cover ? " ob-card--linked" : ""}`}>
      {c.cover && (
        // The whole card opens the primary link's destination: the OpenBot
        // page from the Overview, open.bot from the OpenBot page. The visible
        // primary button stays the accessible link; the cover is for pointers.
        <a className="ob-card-cover" href={c.cover} aria-hidden="true" tabIndex={-1} />
      )}
      <div className="ob-card-pixels" aria-hidden="true">
        <div className="ob-card-glisten" />
      </div>
      <div className="ob-card-content">
        <div className="ob-lockup">
          <span className="ob-mark" />
          <span className="ob-wordmark">
            OpenBot<sup>™</sup>
          </span>
          <span className="ob-card-tag">{c.tag}</span>
        </div>
        <p className="ob-card-title">{c.title}</p>
        <p className="ob-card-body">{c.body}</p>
        {(c.primary || c.secondary) && (
        <div className="ob-card-actions">
          {c.primary && (
          <a className="ob-card-button" href={c.primary.href}>
            {c.primary.label}
            <span className="ob-card-arrow" aria-hidden="true">→</span>
          </a>
          )}
          {c.secondary && (
            <a
              className="ob-card-link"
              href={c.secondary.href}
              {...(external(c.secondary.href) ? { target: "_blank", rel: "noopener" } : {})}
            >
              {c.secondary.label}
              <span className="ob-card-arrow" aria-hidden="true">↗</span>
            </a>
          )}
        </div>
        )}
      </div>
      <div className="ob-card-visual" aria-hidden="true">
        <div className="ob-card-panel">
          <p className="ob-card-panel-label">Connect a custom agent</p>
          <div className="ob-card-agents">
            {AGENTS.map((a, i) => (
              <span key={a} className={`ob-card-agent${i === 0 ? " is-on" : ""}`}>
                <img src={`/images/agents/${a}.svg`} alt="" />
              </span>
            ))}
          </div>
          <div className="ob-card-bot">
            <span className="ob-card-orb" />
            <span className="ob-card-bot-name">
              Research Bot
              <span className="ob-card-bot-host">Hosted anywhere</span>
            </span>
            <span className="ob-card-status">Connected</span>
          </div>
        </div>
      </div>
    </div>
  );
};

// The OpenBot page's call to action: one button to open.bot and, at the top
// of the page, OpenBot's GitHub stars. openbot-stars.js fills in the count
// (data-ob-stars), so it stays current; until it loads, the link reads
// "GitHub stars" with no number.
export const OpenBotActions = ({ placement, stars = false }) => (
  <div className="ob-actions not-prose">
    <a
      className="ob-actions-button"
      href={`https://open.bot/?utm_source=ag-ui-docs&utm_medium=referral&utm_campaign=openbot&utm_content=${placement}`}
    >
      Explore OpenBot
      <span className="ob-card-arrow" aria-hidden="true">→</span>
    </a>
    {stars && (
      <a
        className="ob-actions-stars"
        href="https://github.com/CopilotKit/OpenBot"
        target="_blank"
        rel="noopener"
        data-ob-stars=""
      >
        <span>GitHub stars</span>
      </a>
    )}
  </div>
);

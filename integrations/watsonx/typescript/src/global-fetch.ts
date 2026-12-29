// Resolved at call time, so a replaced global fetch still applies.
export const globalFetch = (url: string, init: RequestInit) => fetch(url, init);

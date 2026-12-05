# Links

[docs](../../../README.md) > [attack-resistance](../../README.md) > [malicious-content](../README.md) > links

Links are how phishing works: a "claim your refund" page that asks for a seed phrase, a token name that carries a URL, a document whose link text shows one site and points to another.

## Checks on every link

Shared by documents, pictures, web pages and typed links ([check.py](../../../../source/packages/security/document_reader/reader/links/check.py)):

- unsafe scheme (anything but http and https) in a typed link or a document. On a web page such links are ignored, because a page's links are never followed;
- a hidden user name in the URL (`https://metamask.io@evil.example`);
- a raw IP address;
- an internationalised or look-alike domain;
- a link shortener;
- link text that shows another site than the one it points to.

Reasons are one short line and never quote the URL, its text or the site's name, because the document controls those.

## Known scam sites

ScamSniffer's public list of crypto phishing sites ([scam_list.py](../../../../source/packages/security/document_reader/reader/links/scam_list.py)):

- A **typed** link that is on the list, or redirects to a listed site, is always rejected and never fetched.
- Inside a document or page: up to 5 distinct listed sites give a warning, more reject it.
- Official sites (such as metamask.com and ethereum.foundation) and their subdomains are never treated as listed, whatever the saved copy holds.
- The list is downloaded whole (about 2.6 MB compressed), at most once a day, so nobody learns which links you check.

## Reputation (optional)

With `SAFE_BROWSING_API_KEY`, Google Safe Browsing is asked about the typed link and its final redirect only ([reputation.py](../../../../source/packages/security/document_reader/reader/links/reputation.py)).

## In the chat

Even after these checks, a reply that links to a site the user did not type and that is not well known is withheld when the link carries an address or hash, or came from a tool result. The page makes only known sites clickable and always shows a link's real domain. See [replies](../../guardrails/replies/README.md).

Back to [malicious-content](../README.md).

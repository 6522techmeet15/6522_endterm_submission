# Privacy

[docs](../README.md) > privacy

What stays under your control, what each outside party can see, and why anything is shared at all.

## The rules

1. **Keys and seed phrases never reach a model.** A message holding one is blocked in the page before it is saved, sent or logged. A document showing one is rejected by the reader. And every model call goes through a gate that redacts secrets, whatever sent them ([secrets](secrets/README.md), [security](../attack-resistance/security/README.md#no-secret-reaches-a-model)).
2. **The default model runs on your computer.** With it, your chat never leaves the machine.
3. **A hosted model reads placeholders, not your values.** Names, amounts, addresses, times and personal details become `<CONTACT_1>`, `<AMT_1>` and so on before the model reads the message, and are put back only in the page.
4. **Every outside service is optional or replaceable**, and each can go through Tor so it does not learn your IP address.
5. **Nothing goes on chain that the task does not need.** No reason, name or chat text is ever put into a transaction.
6. **Earlier turns are not resent as they were.** Pasted text, documents and the model's earlier replies are replaced by short markers in later turns, so they are not sent to the model again ([trusted history](../attack-resistance/security/README.md#only-trusted-history-reaches-the-model)).
7. **No usage data.** ETHPS sends none, and turns off the analytics in the libraries that would ([network](network/README.md#no-usage-data)).

## Who sees what

| Party | Sees | Does not see | Why it is needed | How to avoid it |
|---|---|---|---|---|
| Local model (Ollama) | the chat as written | n/a, it is on your computer | understanding the request | n/a |
| Hosted model company (Anthropic, OpenAI, Gemini, OpenRouter) | the chat with private values replaced, your API key's account, your IP unless you use a proxy | names, amounts, addresses, times, phone numbers, emails, words you marked private, keys | only if you choose a hosted model | use the local model, Tor, or zkAPI |
| zkAPI server | a payment proof and a key request | the prompt, which deposit paid | paying for a hosted model without an account | use the local model |
| Your wallet's node (MetaMask's, or yours) | your address, balances you read, transactions you send | the chat | reading the chain and sending | your own node, or Anvil |
| Second node for payment checks (Helios through the chat server, or the public node) | the reads a payment check needs | the chat | stopping one lying node from faking a balance, an ENS name or a price | your own `rpc_url` |
| Etherscan (optional) | the address looked up | the chat | history beyond this session | leave the key empty; history comes from your node |
| Google Safe Browsing (optional) | a link you typed and where it redirected | links inside documents, the chat | link reputation | leave the key empty |
| ScamSniffer list | that someone downloaded the whole list | which links you check | blocking phishing sites | n/a |
| A website you link | a fetch from the document reader | who you are, unless the proxy is off | reading it for you | do not link it |
| CoW order book | your signed limit order | anything else | filling the order | do not use limit orders |
| WalletConnect relay (only with a phone wallet) | the project ID and an encrypted session between the page and the phone | the transactions' contents, which are end-to-end encrypted | connecting a phone wallet | use a browser wallet; leave `walletconnect_project_id` empty to turn it off |
| MetaMask and its services | what MetaMask's own node and services see: your address and what you sign | the chat, anything the page did not send to MetaMask | holding your key and signing | `./ethps browser` opens ETHPS in a separate browser profile whose traffic, MetaMask included, goes through your proxy ([Tor](network/tor/README.md)) |
| Anyone reading the chain | what each transaction makes public (see [public data](public-data/README.md)) | the chat, names, reasons | that is how Ethereum works | see public data |
| Our team | nothing | everything | n/a | n/a |

## By setup

What leaves the computer depends on three choices: the model, the network route, and which optional lookups you turn on.

| Setup | The model sees | Outside parties learn your IP? | Notes |
|---|---|---|---|
| Local model (default), no keys set | the chat as written, on this computer only | only the chain node, when the page reads or sends | nothing about the chat leaves the computer |
| Hosted model (Anthropic, OpenAI, Gemini, OpenRouter) | the chat with private values replaced by placeholders, and only trusted history from earlier turns | the model company does, unless `LLM_PROXY_URL` is Tor | the company also knows your API key's account ([hidden values](hidden-values/README.md)) |
| zkAPI | the same placeholders | no, if the zkAPI client runs in its Tor mode | which deposit paid is hidden; the deposit itself is public ([zkAPI](network/zkapi/README.md)) |
| Any model, with `LLM_PROXY_URL` set to Tor | as above | no, for everything ETHPS sends itself: the hosted model, the chain relay, the light client, Etherscan, links the reader opens | MetaMask is not covered unless you use `./ethps browser` ([Tor](network/tor/README.md)) |
| With an Etherscan key | as above | Etherscan sees the address looked up | without a key, history comes from your own node ([lookups](network/lookups/README.md)) |
| With a Safe Browsing key | as above | Google sees a link you typed and where it redirected | links inside documents are never sent |
| Light client on | as above | the light client's node sees the reads a payment check needs | it is the second node that stops one lying node ([light client](network/light-client/README.md)) |

A chat can switch model. When it moves from a local model to a hosted one, the hosted model gets the chat read again with private values hidden, never what the local model read ([models](../user-control/models/README.md)).

## Pages

- [hidden-values](hidden-values/README.md): how private values are found and replaced before a hosted model reads them
- [secrets](secrets/README.md): blocking seed phrases, private keys and API keys
- [network](network/README.md): Tor, the light client, zkAPI and the other outside lookups
- [public-data](public-data/README.md): what each task puts on chain or in a public order book, and what it leaves out
- [local-data](local-data/README.md): what is stored on your computer and what is logged

## Trade-offs

Privacy here never weakens a check. The hidden values are put back before the page checks a proposal, so the checks always see the real address and amount. The span tagger also does not have to be perfect for money to be safe: a value it misses stays visible to the hosted model, which is a privacy miss, not a wrong payment. The measured misses are in [failure_analysis.md](../failure_analysis.md).

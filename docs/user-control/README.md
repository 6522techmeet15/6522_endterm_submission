# User control and independence

[docs](../README.md) > user-control

ETHPS is software you run yourself. There is no ETHPS server on the internet, no account with us, and no key held by our team. If our team disappeared tomorrow, everything below would keep working.

## In one table

| Question | Answer |
|---|---|
| Who holds the keys? | Your wallet (MetaMask, another browser wallet, or a phone wallet). ETHPS never sees a seed phrase or private key. |
| Who signs? | Your wallet, after you confirm on its own screen. No ETHPS program can sign a transaction from your account. |
| Where do the checks run? | In the page on your computer, next to the wallet. |
| Which servers does it need? | Only the ones it starts on 127.0.0.1: the chat server, the document reader, the page. |
| Does it need a hosted model? | No. The default is a model on your own computer through Ollama. Hosted models are an option. |
| Can I read the code? | Yes. Everything is in this repository, and debug mode shows every model call, tool call and check. |
| What if a provider goes down? | Swap it out. Model, network node and wallet are all settings. With the zkAPI model you can fall back to the local model. |
| Can an AI assistant change the code that checks it? | Not the installed copy: it is read-only and checked against a hash list. |

## Pages

- [running-locally](running-locally/README.md): what runs where, on which port, and what never leaves the computer
- [models](models/README.md): local models, hosted options, the per-chat model picker, the zkAPI fallback
- [wallets](wallets/README.md): MetaMask, other browser wallets, phone wallets, and what each can do
- [install-and-updates](install-and-updates/README.md): the no-terminal installer, the read-only copy, updates and uninstall
- [inspecting](inspecting/README.md): debug mode, the Agent communication and Network tabs, logs

## Related

- [components.md](../components.md): every part, what it sees and whether it can sign
- [privacy](../privacy/README.md): what leaves your computer when you do choose an outside service

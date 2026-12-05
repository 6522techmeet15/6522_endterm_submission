# Recipients

[docs](../../../README.md) > [features](../../README.md) > [payments](../README.md) > recipients

| You write | What happens |
|---|---|
| A saved contact's name | exact match only (case and spaces ignored), from your own address book. Never from history, documents or the model ([address-book.ts](../../../../source/packages/core/permissions/address-book.ts)) |
| A name with a typo ("rahol") | no guess. If saved names are close, the page shows them as buttons; you pick one or type the exact name. The model never sees the suggestions ([similar-contacts.ts](../../../../source/packages/core/intent/similar-contacts.ts)) |
| A name several contacts share ("priya") | names none of them; the assistant asks |
| An ENS name (`alice.eth`) | the model passes the name itself, never an address. Code reads it from the ENS registry through your node and checks it again at approval; the card asks you to tick the address it points to ([ens.ts](../../../../source/packages/core/ens/ens.ts)) |
| A 0x address | used as typed. If it is not a contact, the card says so; if it is not a contact and this is the first payment to it in this app, the card says to compare every character |

## Safety checks on any recipient

- **Look-alike:** an address that starts and ends like a contact but is different is refused. That is address poisoning: scammers send tiny transfers from such addresses so they show up in your history.
- **Named-contact mismatch:** if you named a contact but the proposal pays another address (from a tampered invoice, say), it is refused. If you typed that other address yourself, it is not refused: the card warns and names both addresses (a warning, not a required tick), and it is never paid automatically.
- **Token contract:** sending tokens to the token's own contract is refused; they would be lost.
- `check_address` tells the assistant, and you, whether an address is a contact, a look-alike, a contract or an EIP-7702 delegated account.

## Contacts

Contacts are kept per network in `general.db` on your computer, managed in the page's Contacts panel, at most 100 per network. No agent tool can add or change a contact.

Back to [payments](../README.md).

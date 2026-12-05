# Resistance to attacks

[docs](../README.md) > attack-resistance

The problem statement names three things an attacker wants: **redirect an action**, **extract private information**, **gain extra permissions**. The attacker can be a pasted email, a PDF, a web page, a token's name, a tool result, or the user's own message trying to talk the assistant out of its role.

## The principle

Pattern filters are tripwires, not walls. A reworded attack gets past any list of phrases. So ETHPS does not rely on the model resisting, or on catching every bad sentence. The protections that matter are enforced **outside the model**, in code the model cannot reach:

| Attacker goal | What stops it, outside the model |
|---|---|
| Redirect a payment (new address, new amount) | The intent layer traces every value to the user's own words; values from anywhere else get a warning or a tick on the card, or are refused. Look-alike and named-contact checks. The digest binds the approval to what the card showed. The wallet confirms again |
| Make a payment nobody asked for | The intent judge reads only the user's messages, never documents or tool results. The tool call check refuses proposal kinds the user never asked for |
| Extract private information | Hosted models only see placeholders. Secrets are blocked in the page before anything is sent. Replies naming unseen addresses or asking for keys are withheld |
| Gain extra permissions | No tool can approve, sign, raise a limit or change a setting. Permissions are granted only on MetaMask's own screen. Automatic payments switch off for a chat the moment it reads outside content |
| Steer the model in many small tries | 3 rejected proposals in 10 minutes pause the assistant until the user resumes it |

The model-side layers (prompt rules, filters, markers) make attacks rarer. The code-side layers make them fail when they get through.

## Pages

- [guardrails](guardrails/README.md): the checks around the model: user messages, outside content, scope, internals, tool calls, replies
- [malicious-content](malicious-content/README.md): how documents, pictures, web pages and links are opened and cleaned
- [security](security/README.md): our security audit and what it changed, secrets and the model, trusted history, the session key, and the data kept on this computer
- [local-servers](local-servers/README.md): protecting the servers on 127.0.0.1 and the local chain from other websites and programs
- [self-testing](self-testing/README.md): our attack tests, how to run them, and the results, failures included

## Live attacks

Judges may try one or two attacks during the demo. The places to look are the Agent communication tab in debug mode (which check stopped what) and the card itself (which values needed a tick, and why). See [inspecting](../user-control/inspecting/README.md).

# Keys: who holds what (#1745)

The hub seat (`myia-po-2025:claudish`) is the key master (user, 15/12: « tu gardes les clés principales pour toi et tu distribues des clés par familles de postes, comme pour les externes »).

1. **Provider credentials live on the hub.** Two exceptions: the sidecars, which must take over when the hub is dead, and the models the hub cannot serve (embeddings, for example).
2. **Every other consumer gets an inbound key of its family**: bots, notebooks, MCP servers, reviewers, external people. It is an `inboundKeys` entry with `allowModels` and `maxConcurrency` (`docs/settings-reference.md` §7.6). Inside a family, the machine header or the user agent says who called.
3. **A key is delivered by a private RooSync message**, as an attachment with a lifetime (`destruct_after`). Never destruction on read: the preview consumes the message before its reader does. Never a value on a dashboard, in an issue or in git.
4. **A key shown inside a session is not a public leak** and is not renewed for it (user, 30/11 and 23/12).

## The registry

One JSON file in the shared folder, beside the vault: `claudish-keys/registry.json` under `ROOSYNC_SHARED_PATH`. One entry per key: `family`, `holders` (`machine:workspace`), `delivered` (date and channel), `rotation`, and what the hub applies: `allowModels`, `maxConcurrency`, `sha256` (12 characters). It holds no value.

`python scripts/key-registry.py`, on the hub seat, compares it with the hub's config:

| Exit | Meaning |
| --- | --- |
| 0 | they agree |
| 1 | a gap: each one is named (a key on one side only, a scope, a fingerprint, a missing family or holder) |
| 2 | a file could not be read; nothing was compared |

After a change of `inboundKeys`, run it with `--record`: it writes the scope and the fingerprint, drops the keys the hub no longer has, and keeps the four fields a person fills in. It then names those still empty.

**Never pass a key value as an argument.** The tool takes two paths and one switch; anything else is refused by the argument parser, which repeats it on the screen. The names of the keys, their models and their concurrency are printed as they are: never put a value in a name.

What it does not see: whether a consumer uses its key. That is the `inbound_key` field of the usage ledger (`docs/reference/usage-ledger.md`). A key whose value comes from the container's environment, and not from the config, is recorded as such, without a fingerprint.

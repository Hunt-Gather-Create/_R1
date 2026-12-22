# Git hooks SOP reference for Runway checkouts of `_R1`

Copyable reference. One doc. Revised 2026-12-22 under `_R1#227`, after the operator ruled on 2026-12-21 that the writing rules are instructions, not commit guards. Every output below was run on 2026-12-22 and is pasted, not paraphrased. The standard this implements is `agency-os/docs/sops/git-hygiene-v2.md`, owner OpEx. The fleet pointer is opeff `docs/standards/git-hooks-where-things-are.md`. The tracker is opeff#1008. Do not add rules here; add them to the SOP.

## 0. Where Runway stands today

The hooks are on `Hunt-Gather-Create:runway`. A seat does not vendor anything; it clones and wires.

The pre-commit is a secret-file check only. It refuses a commit that stages a secret-shaped file, such as `.env` or a private key. It does not check writing. The writing rules live as instructions in the Voice section of the repo's `CLAUDE.md`. A seat follows them by hand; no hook enforces them.

Historical, before `_R1#227`: the pre-commit also loaded the fleet's central voice core and `.githooks/voice-lint-local.sh`, and refused dash characters. Both arms are gone, and so is the reason `CAPTURE-MANIFEST.json` mattered to a commit.

## 1. What is on trunk, by blob id

Blob ids are `git hash-object` ids, read with `git rev-parse HEAD:<path>` on the `_R1#227` branch. Two files with the same blob id are byte-identical.

| Path in `_R1` | Blob id | Job |
|---|---|---|
| `.githooks/pre-commit` | `8dbf2f0342ef13706f833f31cdab069c8c3e572a` | Refuses staged secret-shaped files: `.env`, `*.pem`, `*_rsa`, `*.p12`, `id_ed25519`. Nothing else. |
| `.githooks/commit-msg` | `72166b4645e10d219109ab13a5e353c489cbaf00` | Fleet file. Blocks a closing keyword followed by a scope qualifier; warns on a bare closing keyword. |
| `.githooks/pre-push` | `dd8d1477e2b5ac065ab154fd8d8ecc9627cbb0e3` | Runway shim. Execs `scripts/hooks/pre-push`. See section 3. |
| `scripts/install-hooks.sh` | `e028b904be8139ba34f78d2d1879037fa861aef6` | Fleet installer, byte-identical to opeff's. Writes an absolute `core.hooksPath` resolved from `--git-common-dir`. |
| `scripts/lib/commit-close-keyword.mjs` | `f23292b9d983e8651016a69c1fdc575afedbae7c` | Library the commit-msg hook imports. |
| `scripts/hooks/pre-push` | `109e9efe60fb794b4750f235bfd6c943653506e0` | Runway's real pre-push: the full Vitest suite, then the hygiene guard. |
| `scripts/hygiene-guard.sh` | `0d198020d8c0c310c18c853e058101382b3b3a87` | The fossil guard from `_R1#167`. |

Do NOT restore `.githooks/pre-commit` from the fleet blob `14c9b4ec`, from an older `_R1` commit, or from any other repo. Each of those brings a writing check back.

## 2. The exact commands for a new checkout, in order

Run from the checkout root.

```sh
# 2a. Clone the PARENT, not the fork, so origin/runway is the real trunk.
git clone --branch runway https://github.com/Hunt-Gather-Create/_R1.git _R1
cd _R1
git remote add fork https://github.com/jasonburks23/_R1.git

# 2b. Wire the hooks. Once per checkout; a worktree inherits the checkout's pin.
sh scripts/install-hooks.sh

# 2c. Put back the mode bits the installer flips. See section 3.
git checkout -- scripts/*.mjs

# 2d. Only if origin is the fork: tell the hygiene guard which remote is trunk.
git config hygiene.remote upstream
git config hygiene.trunk runway

# 2e. Refuse one commit by hand: a staged .env must be refused.
echo 'SECRET=value' > .env
git add -- .env
git commit -m "scratch: expected to be refused"; echo "exit $?"
git rm -q --cached .env
```

Delete the probe `.env` by its literal path when done. If `origin` is the fork instead, step 2d is required and step 2a's remote names are swapped. Cloning the parent is preferred; the fork's `runway` is not advanced by merges and misled five findings in one week.

## 3. What is different on `_R1`

**The pre-commit runs one arm.** The secret-file check. It needs nothing outside the repo, so a commit works on a machine with no agencyos mirror at all. `scripts/hooks/pre-commit.test.ts` proves this with `HOME` pointed at an empty directory.

**The pre-push is Runway's own.** `scripts/hooks/pre-push` runs the full Vitest suite and then `scripts/hygiene-guard.sh`. `.githooks/pre-push` is a shim that execs it. Every push therefore runs the full suite.

**A fork checkout must name its trunk.** The guard defaults to `origin/runway`. On the fork that ref is not advanced by merges, and without step 2d a push is refused with `hygiene-guard BLOCK: could not resolve an install point`. That refusal is correct: the guard will not measure against a trunk it cannot see itself on.

**The installer flips mode bits.** `scripts/install-hooks.sh` runs `chmod +x` on `scripts/*.mjs`. Four of those files are tracked 100644 and have no shebang, so `git status` shows four mode-only lines after 2b. Per `_R1#178`, do not commit the flips; step 2c resets them. The installer is the fleet blob, so narrowing its chmod is an opeff change, not an `_R1` one.

**No escape hatches.** `git commit --no-verify` and `git push --no-verify` are not permitted for any Runway seat. `RUNWAY_SKIP_PREPUSH=1` is not permitted either, load included, per Overwatch on 2026-09-26: if the suite cannot complete, wait and retry, or report blocked.

## 4. The commit the hook must refuse, and what it prints

Measured 2026-12-22 in a scratch repo with this branch's `.githooks/pre-commit` installed and `HOME` at an empty directory. Exit 1 and HEAD does not move.

```
pre-commit BLOCK: possible secret file(s) staged:
.env
Remove the flagged file from the commit. If you believe the gate is wrong, ask Overwatch.
exit 1
```

In the same scratch repo, a markdown file with an em dash on its first line committed with exit 0.

## 5. The certifier

opeff's `scripts/git-hygiene-certify.mjs` proves firing by committing a markdown probe with an em dash and expecting a refusal. On `_R1` that commit now succeeds by design, so the certifier reports NOT-PROTECTED here. That result is expected after `_R1#227` and is not a fault in the checkout. Section 2e is the firing check for this repo.

## 6. History

Before 2026-09-11 the TP checkout had only a pre-push. The fleet hooks were vendored under `_R1#178`. On 2026-09-27 PR 201 moved the pre-commit onto the central voice core plus a local code-file arm. On 2026-12-21 the operator ruled that writing rules are instructions, and `_R1#227` removed both voice arms, leaving the secret-file check.

## 7. What "done" means for a Runway checkout

1. `sh scripts/install-hooks.sh` has been run in that checkout.
2. `hygiene.remote` and `hygiene.trunk` are set if `origin` is the fork.
3. Step 2e refuses the staged `.env` with exit 1.

The installer proves wiring. Step 2e proves firing. Both, or it is not done.

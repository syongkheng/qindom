## tools

Command-line tools, run by hand on the server. **Nothing here is reachable over HTTP or Telegram** (test-enforced).

## recoverNotes: break-glass recovery of secret notes

For a couple who cannot open their guestbook's secret notes themselves and ask you to. It writes the same CSV
their own export gives, notes opened, and records every step. The couple are emailed that their notes were
opened before the file is written; if that email can't be sent, the tool says so (tell them yourself), records it,
and still writes the file.

### Before you start

- **The couple's consent, as a file**: a JPEG, PNG or PDF of at most 5 MB (a signed note, a screenshot of their
  message). Make sure it really is from the couple of that guestbook: the tool stores it, it cannot judge it.
- **The guestbook's id**: the number in its address, `wedding.awense.com/guestbook/<id>`.
- **Your user id**: the 8-character id of your own owner account (admin.awense.com, Users). The account needs the
  `SYSTEM_R5` role and a verified email: the code goes there and nowhere else.
- The release with this tool is deployed (`deploy.sh` ships the compiled tool and runs its migration).

### Run it (on the server)

```sh
# 1. from your Mac: copy the proof to the home folder, outside the project
scp -i ~/desktop/dev/qindom-mbp.pem consent.jpg ubuntu@ec2-52-220-202-154.ap-southeast-1.compute.amazonaws.com:/home/ubuntu/

# 2. on the server, from the project folder (it reads .env there). Use this node: the system one is too old.
cd /home/ubuntu/qindom
NODE_ENV=prd /home/ubuntu/.nvm/versions/node/v22.21.0/bin/node src/tools/recoverNotes.js \
  --event 12 --admin Ab3dE9xz \
  --reason "Couple lost access to their email, asked on 3 Jan" \
  --proof /home/ubuntu/consent.jpg --out /home/ubuntu/notes-12.csv
# 3. type the 6-digit code from your email (5 tries, 10 minutes)

# 4. from your Mac: fetch the file, then remove both copies on the server
scp -i ~/desktop/dev/qindom-mbp.pem ubuntu@ec2-52-220-202-154.ap-southeast-1.compute.amazonaws.com:/home/ubuntu/notes-12.csv .
ssh -i ~/desktop/dev/qindom-mbp.pem ubuntu@ec2-52-220-202-154.ap-southeast-1.compute.amazonaws.com 'rm /home/ubuntu/notes-12.csv /home/ubuntu/consent.jpg'
```

Hand the CSV to the couple over a private channel, then delete your own copy. `--help` lists the options and
loads no settings. Exit code 0: done; 1: refused or failed; 2: the command was not understood (nothing was
touched or recorded).

The file is written readable by you only. The tool never overwrites a file, and never writes inside the project
folder (`deploy.sh` runs `rsync --delete` over it).

### What it refuses

- A reason under 15 characters.
- An admin who is not an active owner with a verified email.
- A guestbook that is unknown or deleted, has no secret notes, or whose couple **deleted their account** (they
  were promised the notes can never be opened again).
- A proof that is missing, over 5 MB, or not a JPEG, PNG or PDF (by its content, not its name).
- A wrong or expired code. There is no bypass code, in development either.

The role and the guestbook are checked again after the code is typed.

### What is recorded

`tb_guestbook_note_recovery`, one row for each step of each run, refusals and failures included: time, the run's
reference, step, outcome and why, your user id and email, the guestbook's id, your reason, a hash of the couple's
email, how many notes and which messages, the proof's hash, type and size, the proof itself (encrypted, on the
`proof` row), the output path, and who was signed in to the server. Never a note's words or a code. The row for
opening the notes is written **before** they are opened; if it can't be, nothing is opened.

The tool only ever adds rows. Account deletion does not touch them (kept for security, as the privacy policy
says). Rolling the migration back is refused while there are rows.

```sql
-- every run, oldest first (leave proof_blob out: it is the file itself)
SELECT FROM_UNIXTIME(created_dt / 1000) AS at, request_id, step, outcome, detail, admin_external_id, admin_email,
       event_id, reason, note_count, message_ids, proof_mime, proof_size, proof_sha256, output_path, os_user
FROM tb_guestbook_note_recovery
ORDER BY id;
```

### Getting a stored proof back

`<reference>` is the `request_id` above (also printed by the run, and quoted in the couple's email). You need
your owner account and a new emailed code; the export is recorded like a recovery. It works after the guestbook
is deleted.

```sh
NODE_ENV=prd /home/ubuntu/.nvm/versions/node/v22.21.0/bin/node src/tools/recoverNotes.js \
  --export-proof <reference> --admin Ab3dE9xz --reason "Couple asked what we hold on file" --out /home/ubuntu/proof-12.jpg
```

Proofs are encrypted under a key derived from `GUESTBOOK_NOTE_KEY`: change that key and neither the old notes nor
the old proofs open.

### What this does not protect against

The audit records the use of **this tool**. Anyone with access to the server has `.env` (the note key and the
database password), so they can decrypt notes with a script of their own, or change or delete the audit rows, and
leave no trace here. The emailed code stops someone who can run the tool but cannot read the owner's email; it
does not stop someone who controls the server. Keep that access to yourself, and keep database backups: they hold
earlier copies of the audit.

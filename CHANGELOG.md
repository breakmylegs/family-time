# Changelog

Release notes the app shows on its System page (from Phase 8). One plain line per change, newest first.

## 0.15.2

- In Admin, what you type straight after the page opens is kept. Before, a setting's box could empty itself a moment after you started typing.
- On Approvals, Undo now puts you back on the card that came back, so a screen reader or keyboard carries on from there. Before, the place could be lost after Undo.

## 0.15.1

- Family time starts by itself again after the server restarts. Since its settings moved into Admin, a restart could not read them before the database was up, so nothing started; the database now comes up first.

- The nightly backup works again when the server starts it by itself. Its timer gives it no home folder, and the backup tool would not start without one; it now keeps its cache in Family time's own `backups` folder.

- The nightly backup can store the keys again: it had looked for the keys repository's password in the wrong folder. The server check and `measure.sh` now say to use `sudo` when the server keeps its settings readable by root only, instead of saying nothing is deployed.

- After the settings moved into Admin, the server check and the nightly backup could no longer tell which AdGuard Home to use, so no backup was made. Both now read Admin. When the server can't read Admin, or a backup repository won't open, the message now says why, in the words of whatever refused.

- A new Admin area, under Settings, for the settings Family time runs with, each with a note on what it does and when a change takes effect. It covers the log level, the server's address and kiosk ports, which AdGuard Home to use, how to reach it and Family time's password in it (locked so only the part that talks to AdGuard can read it), where points and pocket money are kept, where the backups go, whether AI runs on the server, and the practice family's addresses. You can start and stop the practice family from Admin too, once its timer is installed on the server (docs/setup/practice.md), and Admin shows the link to open. Settings needed at start-up apply when you next run `./scripts/update.sh`. Your next update moves the old settings files on the server into Admin, then removes them.

- Restoring a backup onto a new server now works straight after the first update, as the setup guide describes. If the restore can't finish, your live data is left exactly as it was. `--confirm "restore live"` lets a script run it without a terminal.
- If your tablet reaches the kiosk through another address, set `KIOSK_PUBLIC_URL`, and Settings shows that address with the pairing code.

- A practice family, for trying Family time on your phones and tablets before the family uses it. `./scripts/ft.sh practice start` gives you a link to sign in as Mum, Dad or Gran, and a practice kiosk where you can be Ollie or Jamie. Nothing in it reaches your real family, your AdGuard or anyone's phone, and it switches itself off after three hours.

- Updates need much less memory on a small server, because they build fewer parts at once. Family time's health check also costs the server less. `./scripts/measure.sh --baseline 600` measures each part of Family time over ten minutes and saves the results as a table.

- A first update now works from a fresh start: over an empty database, and with a bundled AdGuard that hasn't been set up yet. Family time starts, and says plainly that AdGuard is waiting for `./scripts/ft.sh adguard-setup --yes`, rather than reporting it as stopped.
- Updating no longer stops at the database step with "Permission denied". Before it changes anything, an update now also tries starting the new version exactly the way your server runs it, and stops safely if it can't.
- Once it's bedtime, Allow, Block and Pause no longer offer "Until bedtime", which would have ended straight away or lasted until the next night. Choose 30 minutes, 1 hour or Until tomorrow instead. "Until tomorrow" chosen after midnight now means this morning at 07:00, not the morning after.
- Family time asks much less of the server it runs on. It needs about half the memory it did, and does far less while nobody is using it. The Besu ledger now makes a block only when there are points to record (or once an hour), instead of every five seconds, so it barely grows when the family is quiet. Nothing you see changes.
- `./scripts/measure.sh` shows what Family time is using on your server: memory and processor for each part, how big the ledger and the database are, and how fast they grow.
- If you keep the points history on the Besu ledger, the nightly check no longer says points are missing from the ledger when they were only added in the last few seconds. When it does find a difference, `./scripts/ft.sh ledger-check` now says what it asked the ledger and what came back.
- If you keep the points history on the Besu ledger, a new ledger now starts making blocks straight away. Before, it could sit still, so points never reached it. It also stops with a clear message if its key doesn't match the one it was set up with.
- Control no longer says a device is confirmed while an allow rule of your own in AdGuard lets one of its blocked apps through. It shows Not confirmed and names the rule.
- The part of Family time that faces the internet no longer holds your AdGuard password. Only the background service that changes AdGuard has it.

## 0.15.0 (sign in with your own service)

- Owners can sign in through whichever sign-in service the home already runs, such as Authelia or Authentik, not only Authentik. The app shows its name ("Sign in with Authelia"), which you set on the server.
- If your sign-in service doesn't ask you to sign in again, Family time now says so plainly, with what to do, instead of failing the same way each time.
- The setup guide covers Authelia, and warns not to put a sign-in gateway in front of Family time.

## 0.14.0 (your own AdGuard)

- Family time now uses the AdGuard Home you already run on your home network, by default. Running its own AdGuard is still there as an option you choose when setting up.
- Setting up asks for your AdGuard's address and a user for Family time, and the password without showing it. Before each update, the server checks it can reach your AdGuard, the login works and the version is one Family time supports, and says what to fix if not.
- Before changing anything in your AdGuard, Family time shows each setting as it is now and as it would be. You can also leave your AdGuard's own settings alone and let Family time manage only its own devices and rules.
- Nightly backups copy AdGuard only when Family time runs it. Your own AdGuard is backed up wherever it runs.

## 0.13.0 (Phase 12, privacy and every family)

- When more than one child uses the kiosk, the Me page opens only with the child's own PIN, so brothers and sisters can't read each other's things or questions about rules.
- The kiosk calls you what your children call you: Mum and Dad unless you choose other words in Settings, Kiosk, such as Dad, Mum and Mum, or Nana and Grandad.
- The owner can remove a child from the server's command line, and with --erase delete what they wrote and your notes about them. The points history and audit log are kept.
- The kiosk's Me page keeps to its limits, such as how many questions can wait at once, even when it's tapped quickly.

## 0.12.0 (Phase 11, from the research)

- Settings and habits outside Family time, on Set-up: a short checklist for each child, such as YouTube autoplay off and a daily limit in Roblox, chosen by the child's age. Tick each one once you have done it.
- Me on the kiosk: your child can add things they did away from screens, things they are learning, and questions about any rule. You send praise from Family, mark a skill once they can do it, and answer a question on Approvals or add it to the family review. Praise, never points.
- Two estimates for the pilot measures, on Family: screen time Family time can't see each week, and how your child has seemed each month. The spreadsheet has both.
- Things done away from screens count towards the variety in the pilot measures, and are cleared after 13 months like the other measures.
- A Children's Code self-assessment and a data protection impact assessment template, in docs/privacy.

## 0.11.0 (Phase 10, Authentik sign-in)

- The owner can also sign in with Authentik, once it is set up on the server and linked in Settings. Passkeys keep working as before.

## 0.10.0 (Phase 9, the whole brief)

- Time to find a stopping point: from the pilot's transitions phase, when a planned session or an Allow ends on its own, the app stays allowed for a few more minutes (5 unless you change it) so your child can finish a level or a video. Never into wind-down or bedtime, and Pause and Block still start within a minute.
- The whole family on the Family screen: each parent's own screen time this week, beside your child's, and one family challenge at a time, such as screen-free tea, that anyone can tick, on the phone or the kiosk.
- Set-up in Settings for the owner: add, change and remove devices, set each child's rule for each group of apps, move apps between groups, and change the family's schedules. Most changes no longer need the command line.
- Alerts when blocking stops because AdGuard isn't answering or its protection is off, and when it's working again, plus a reminder an hour before the week resets that the family review is ready.
- Optional matching on a savings goal: you add a share of the pocket money your child earns each week, shown as Matched by Mum and Dad.
- Optional local AI in the stack, with no data leaving the house (the ai-local profile).
- The server's health check now covers AdGuard and, when it is on, the Besu ledger. Only the ledger's own account can write to the chain, and the admin key isn't made again once it has been used.

## 0.9.0 (Phase 8, ready for the pilot)

- Nightly backups, encrypted, with the family's data, settings and keys kept apart. Each one can be restored into a scratch copy to prove it works.
- A System page for the owner: version, health, the last backup, what the pilot phase has switched on, how long data is kept, the audit log and these notes.
- Export the family's data as one file.
- Old data is cleared on schedule: sign-ins after 30 days, measures after 13 months, the audit log after two years. The points history is kept.
- Pilot measures on Family, week by week, with a spreadsheet download.
- Maintenance mode, so the app can say "back soon" while the server is worked on. Allow, Block and Pause still work; what is already set keeps working.
- An alert to owners when a backup fails or none has run for a day and a half.
- Brothers and sisters sharing the kiosk can each have a four-number PIN, set by the owner in Settings, Kiosk.
- Easier to use with a screen reader, with larger text, and in dark mode on the kiosk: clearer reward tags, text boxes with visible edges, and a clear message when a time won't fit.

## 0.8.0 (Phase 7, AI and connected apps)

- Optional AI, off until the owner switches it on: type what you want on Control, get job ideas, or a short note on the week. Every suggestion is a card a parent approves.
- An assistant such as Claude can connect with a parent's say-so, see what each child can use now, and suggest changes as cards on Approvals.
- AI keys are locked away on the server, each feature has a monthly spending limit, and children's names are replaced before anything is sent to the AI provider.

## 0.7.0 (Phase 6, the kiosk)

- Your child's own screen on a tablet at home: what's on now, the week, planning time, jobs with an "I did it" button, asking a grown-up, a savings goal and ideas for things to do.
- A photo can go with a job, and is deleted 30 days after you answer.
- Sunday questions for the family review, seen only by parents.

## 0.6.0 (Phase 5, the Besu ledger)

- The points history can also be written to a small private blockchain on your server, and checked against it every night.
- The owner's Ledger screen shows every entry and where it is on the chain.

## 0.5.0 (Phase 4, the weekly allowance and jobs)

- A weekly screen time allowance, agreed with your child, given at the start of each week.
- Jobs that earn pocket money or flex points, and things done for love that get praise only. Screen time from jobs is capped at 15% of the allowance.
- Approvals: approve a job with a short note, say not yet, or send praise. Answer requests for time. Each can be undone for 10 seconds.
- Screen time left at the end of the week turns into pocket money, up to a weekly cap.
- A reduction plan that lowers the allowance a step at a time, only after you tick it agreed at the family review.
- Family: what each child has, pocket money to mark as paid, flex points to convert, a savings goal, and an agenda for the weekly review.
- A session you block part way through gives the lost minutes back.
- The points history is kept as a chain that can be checked, and nobody can take points away as a punishment.

## 0.4.0 (Phase 3, parent app control)

- Control shows what is on for each child and why, the day as a timetable with a Now marker, and one plain sentence about now.
- Allow, Block and Pause everything each take a couple of taps, with real end times to choose from. Pause everything asks first.
- Allow, Block and Normal can be undone for 10 seconds.
- Each app says "Starting" until AdGuard confirms the change, then "Working".
- Control updates by itself when something changes, without a refresh.
- Today lists what happened, and after a block or extra time you can tap how it went: calm, grumble or meltdown.
- Every feature has a (?) that explains what it does and, where there is research, why it helps and how strong the evidence is.
- Alerts on your phone when a change can't be confirmed or a device goes quiet. Turn them on in Settings, from the app on your Home Screen.

## 0.3.0 (Phase 2, control engine and AdGuard)

- Family time works out what each child can use right now, why, and until when, from the schedule, the family's rules and any parent's Allow, Block or Pause.
- An Allow stops at bedtime unless you choose Through bedtime.
- Changes reach the child's devices through AdGuard within a minute, and the app only says it is working once AdGuard has confirmed it.
- If a device stops using home DNS for 30 minutes outside bedtime, it is marked quiet.
- About how many minutes each app was used today, from the home DNS log. Only per-minute counts are kept.

## 0.2.0 (Phase 1, accounts)

- Sign in with a passkey: one tap, then Face ID. No passwords.
- The owner invites people by link, as a parent, carer or another owner, and can remove them.
- There is always at least one owner; the database refuses to remove the last one.
- Every privileged action is recorded in an audit log that cannot be changed.
- If the owner loses their phone, a recovery link from the server lets them add a new passkey.

## 0.1.0 (Phase 0, foundations)

- The server runs the api, worker and database, each with health checks.
- Deploys test themselves first and put the previous version back if the new one is unhealthy.
- A database dump is taken before every update.

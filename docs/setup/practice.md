# The practice family

A made-up family (Mum, Dad, Gran, Ollie and Jamie), for trying Family time on your phones and tablets before your own family uses it (ADR 0033). Nothing in it reaches your real family, your AdGuard Home or anyone's phone, and it switches itself off after the hours you choose.

## Set it up once

1. **In Admin, under Practice family,** set the practice family's web address, for example `https://practice.example.com`. It must be different from your real one.
2. **Add its site to your web server.** `deploy/caddy/family-time-practice.caddy` is the Caddy block: change the name in it to that address, then reload Caddy.
3. **To start and stop it from Admin,** install the timer that does what Admin asks:

```bash
sudo cp deploy/systemd/family-time-practice.service deploy/systemd/family-time-practice.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now family-time-practice.timer
```

The app itself never starts or stops anything on the server. Admin records what you ask, and the timer carries it out within a minute, then records how it went.

## Use it

- **From Admin, under Practice family:** choose how many hours, then press Start. Within a minute, Admin shows the link to open on each phone or tablet, and the practice kiosk's address. Stop ends it at once.
- **From the server:** `./scripts/ft.sh practice start [--hours N]`, `stop` and `status` do the same, and print the link.

For a child, open the practice kiosk's address on the tablet, and pair it with a code from Settings, signed in as Mum.

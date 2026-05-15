# @com0/cli

`com0` — Com0 from your terminal.

## Install

```bash
pnpm add -g @com0/cli
```

## Login

```bash
com0 login pub_xxx_secret
com0 use ten_abc proj_xyz
com0 whoami
```

## Send

```bash
com0 send sms      --to +15555550123 --text "Hello"
com0 send email    --to alex@example.com --subject "Hi" --html "<p>Hi</p>"
com0 send whatsapp --to +15555550123 --text "Hi"
com0 send push     --to <device-token> --title "Update" --body "Order shipped"
```

## Inspect

```bash
com0 list templates
com0 list messages --limit 100 --json
com0 logs --topic messages
com0 logs --topic audit | jq .
```

## Config

`~/.com0/config.json` is mode `0600`. You can also use environment variables — `COM0_API_KEY`, `COM0_BASE_URL`, `COM0_TENANT`, `COM0_PROJECT` — which override the file.

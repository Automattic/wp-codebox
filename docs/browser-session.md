# Browser session scope

A persistent [`browser-session`](cli-reference.md#browser-session) may create a
site whose hostname was not known at open. Once the caller knows the exact
hostname, it can add it before navigating, without granting access to sibling
sites:

```sh
wp-codebox browser-session act --session-file ./session.json \
  --navigate-host new-site.wordpress.com --allow-host new-site.wordpress.com \
  --steps-json '[{"kind":"navigate","url":"https://new-site.wordpress.com/wp-admin/"}]' --json
```

`--navigate-host` permits top-level navigation; `--allow-host` permits
subresource requests in block mode but does not permit top-level navigation.
Both flags are repeatable on `act` and `observe`. `observe` can add hosts without
running any steps. Library callers can pass `navigateHosts` and `allowHosts`
arrays in the options to `session.act(steps, options)` or
`session.observe(options)`.

Each flag takes one exact hostname, not a wildcard, IP literal, port, or URL.
The two lists together accept up to 16 new entries per act and 64 new entries
over the session lifetime. An existing entry in the same list does not count;
a host added to both lists counts twice. A refused act makes no additions.
Once accepted, additions persist until close, even if a step subsequently fails.
Host additions do not change read-only method blocking, `allow-mutation`, or
request rules. The `take` command still declares its hosts at open.

When an act adds hosts, its JSON result lists them in `network_policy.added`.
At close, `network-policy.json` records all additions as `{ host, kind,
act_index }`, with `kind` set to `navigate` or `allow` and `act_index` matching
the act's one-based `sequence`. Both `network-policy.json` and `summary.json`
report the final `navigate_hosts` and `allow_hosts` lists.

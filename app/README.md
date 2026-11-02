# Initiative Vision: the Forge app

See the [repository README](../README.md) for what the app does, how to install it and how to run the tests,
and [docs/how-it-works.html](../docs/how-it-works.html) for a guided tour of the code.

```sh
npm install
npm test                                   # agent parity tests, offline
forge deploy -e development                # after forge register
forge install -e development --product jira --site <your-site>.atlassian.net
```

Forge CLI docs: https://developer.atlassian.com/platform/forge/

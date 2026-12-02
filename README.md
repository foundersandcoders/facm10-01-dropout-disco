# facm10-01-dropout-disco

FACM10 Dropout Disco, project 1: a software factory that builds [Picnic](https://github.com/things-we-share/picnic) from its GitHub issues.

Add `ready-for-agent` to a picnic issue. The factory builds it, checks it, and opens a pull request. If it has questions, it asks them in the issue.

How it works, how to run it, and what is still unsafe: [FACTORY.md](FACTORY.md).

```
npm ci
npm test
npm run doctor
```

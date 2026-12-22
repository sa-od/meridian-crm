# Meridian CRM

**An open-source CRM demo you can try in your browser. No signup, no server, nothing to install.**

Meridian is built on [Twenty](https://github.com/twentyhq/twenty), the open-source CRM, and keeps Twenty's modern interface: record tables, kanban boards, record pages, filters and views, dashboards, and the visual workflow editor. The backend is replaced by a **mock API that runs inside the page**, with a realistic dataset (600+ companies, people, opportunities, tasks, notes, workflows) already loaded.

**Live demo:** https://meridian-crm-ashen.vercel.app

## Who this is for

- **Evaluating CRMs?** Click through a Twenty-style CRM with real-feeling data before you commit to hosting anything.
- **Building a product demo, tutorial or test suite?** You get a full CRM UI that is deterministic, free to host as static files, and resettable.
- **Building browser agents, guides or QA automation?** It is a realistic, complex web app that needs no login and cannot break a real customer record.
- **Learning how a modern CRM front end works?** The mock GraphQL engine in `packages/twenty-front/src/demo/` is small and readable.

## What it is not

Meridian is **not a production CRM**. There is no server, no accounts, no email sync, and no multi-user data: your changes live in your own browser only. If you want a CRM to run your business, self-host or use [Twenty](https://twenty.com) itself. Meridian is a fork for demos and experiments, and is not affiliated with or endorsed by Twenty.

## What works

- Browse and search every object: companies, people, opportunities, tasks, notes, dashboards and more
- Filter, sort, group, edit cells inline, create and delete records
- Workflows: create, add and remove steps, activate, test run, duplicate, delete, version history, run history
- Settings screens, data model, members and roles (read-mostly)
- **Your edits survive a refresh** (stored in IndexedDB). Reset everything from **Settings → General → Demo data → Reset demo data**, or open any page with `?reset-demo`.

## Run it locally

Needs Node 22+ and Yarn.

```bash
git clone https://github.com/sa-od/meridian-crm.git
cd meridian-crm
yarn install
REACT_APP_DEMO=true npx nx build twenty-front   # builds the shared packages, then the app (about 90 seconds)
cd packages/twenty-front
npx vite preview
```

Open the address Vite prints. The `build` folder in `packages/twenty-front` is plain static files you can host anywhere (Vercel, Netlify, GitHub Pages, S3). For hot reload while developing, run `REACT_APP_DEMO=true npx vite` in `packages/twenty-front` after the first build.

## How it works

`packages/twenty-front/src/demo/` replaces `fetch` for `/graphql`, `/metadata` and `/client-config`:

- `engine.ts` is a small GraphQL engine over in-memory tables (filters, sorting, relations, aggregates, grouping, record search, create/update/delete).
- `workflows.ts` emulates the workflow API (versions, steps, activation, test runs).
- `persist.ts` keeps only the rows you changed in IndexedDB and lays them over the shipped data.
- `public/demo-data/` holds the dataset; `src/demo/fixtures/` holds recorded answers for settings and metadata screens.

## Licence and credit

Meridian is a fork of Twenty, © Twenty.com PBC and contributors, distributed under the **GNU AGPL v3** (see [LICENSE](./LICENSE) and [NOTICE](./NOTICE.md)). MIT-licensed packages (`twenty-ui`, `twenty-shared`, the SDKs) keep their licences. Code that Twenty ships under its commercial licence (SSO, custom domains, record-level permission rules) is **not included**. If you host a modified version for others, the AGPL requires you to offer them your source.

## Contributing

Issues and pull requests are welcome. Please keep changes to the mock API in `src/demo/` and avoid reintroducing code marked `@license Enterprise`.

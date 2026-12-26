# Anypoint Inventory

Web app that lists the applications in Runtime Manager (CloudHub 2.0, Runtime Fabric, CloudHub 1.0 and hybrid) and the instances in API Manager, with their details. It is read-only.

- `public/`: the page (HTML, CSS and JavaScript, with no framework or build)
- `public/fonts/`: Figtree and Bricolage Grotesque, under the SIL Open Font License
- `api/anypoint.mjs`: Vercel function that makes the REST calls to Anypoint
- `vercel.json`: region (Frankfurt) and security headers

## Deploy

In Vercel: **Add New > Project**, choose this repository and press **Deploy**. You do not need to change any options or set any environment variables.

Every change pushed to the production branch on GitHub is deployed automatically.

## Regions

The app supports the EU (`eu1.anypoint.mulesoft.com`) and US (`anypoint.mulesoft.com`) control planes. To add another, include it in `REGIONS` in `api/anypoint.mjs` and in the Region list in `public/index.html`.

## Connected App

In Anypoint: Access Management > Connected Apps > Create app > "App acts on its own behalf (client credentials)", with the scopes View Organization, View Environment, Read Applications, View APIs Configuration, View Policies and View Contracts. To show the static IPs of CloudHub 2.0 private spaces, also add CloudHub Network Viewer. Alerts also require Manage API Alerts, a scope that also allows changing them.

## Security

- There are no credentials in the code or in Vercel. Each person connects with the Client ID and Client Secret of their own Connected App.
- The secret passes through the function only to request the token and is not stored. The token is kept in an HttpOnly cookie for up to one hour.
- The function only makes read (GET) calls to Anypoint, from a fixed list of allowed paths.
- Never put the Client Secret or exported files in the repository.
- Fields with names such as password, secret or token are hidden on screen by default, and always hidden in the exported JSON. A secret stored under another name is not detected.

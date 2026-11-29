# Kingdom Trader Admin · MCP server (v1, read-only)

Lets Claude look things up in your admin data (orders, licenses, wallet, withdrawals,
plan cohorts, products, settings). It cannot change anything.

## Setup

1. **GitHub**: create a new *private* repository, then Add file -> Upload files and
   drop in everything from this folder (api, lib, package.json, vercel.json, .gitignore).
2. **Vercel**: Add New -> Project -> import that repository -> Deploy
   (it will deploy; it just won't work until step 4).
3. **Firebase key**: Firebase Console -> Project settings -> Service accounts ->
   Generate new private key. A .json file downloads. Do NOT upload it to GitHub
   and do NOT send it to anyone.
4. **Vercel -> your project -> Settings -> Environment Variables**, add:
   - `FIREBASE_SERVICE_ACCOUNT` = the full contents of that .json file
   - `MCP_SECRET` = a long random string of letters and numbers only
     (40+ characters, no symbols). This becomes part of the connector URL.
   Then Deployments -> the latest one -> Redeploy.
5. **Claude**: Settings -> Connectors -> Add custom connector, URL:
   `https://YOUR-PROJECT.vercel.app/api/mcp/YOUR_MCP_SECRET`

## Staying safe

- To cut Claude's access instantly: change `MCP_SECRET` in Vercel and redeploy.
- On first use the server creates `staff/claude` (role `operator`, read-only).
  Set `active` to false there to disable it.
- Every call is written to the `auditLog` collection.
- Make sure your Firestore rules do NOT let browsers read `staff` or `auditLog`.

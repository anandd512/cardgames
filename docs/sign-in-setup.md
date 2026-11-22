# Sign-in setup

CardArena has optional accounts. Players can sign in three ways, and none of them uses a password:

- **Email:** the server emails a 6-digit one-time code.
- **Google**
- **Microsoft:** personal accounts (Outlook, Hotmail, Live) and work or school accounts.

Signed-in players keep their name, avatar and match record across devices. Guests play exactly as before.

If you sign in with Google, Microsoft or an email code and the address is the same, you get the same account. Accounts are linked only on a *verified* email address (see `server/auth/users.js`).

## How it fits together

| Piece | Azure service | Code |
| --- | --- | --- |
| Accounts and pending codes | Cosmos DB (serverless), database `cardgames`, containers `users` and `codes` | `server/auth/store.js` |
| Sign-in code emails | Communication Services Email, sent as `cardarena@mail.ananddeshpande.in` | `server/auth/email.js` |
| Routes, sessions, OAuth | the existing App Service web app | `server/auth/index.js`, `session.js`, `oauth.js` |

- **Sessions.** A session is an HttpOnly, SameSite=Lax cookie that lasts 30 days. The Socket.IO handshake carries the same cookie, so the game server knows which seats belong to which accounts.
- **Codes.** Codes are stored only as an HMAC. Each code expires after 10 minutes and works once. Five wrong guesses burn it. A new code can be requested every 30 seconds, and at most 5 per hour per address. Each IP address is also limited to 10 code requests and 30 code checks per 15 minutes.
- **Google and Microsoft.** Both use the authorization-code flow with PKCE. The server exchanges the code using the client secret, so the browser never sees it. The OAuth `state` is bound to the browser with a short-lived cookie.

If a method isn't configured, its button doesn't appear. If nothing is configured, the Sign in button is hidden and the site works as before.

## Local development

`npm start` runs with no setup:

- accounts are kept in memory,
- sign-in codes are printed to the server console instead of emailed,
- a temporary signing key is generated, so sessions reset when the server restarts.

To try Google or Microsoft locally, set their four variables (see `.env.example`) and run `node --env-file=.env index.js`. Also register `http://localhost:3000/api/auth/oauth/<provider>/callback` as a redirect URI.

## Deploying to Azure

All of these commands use Azure CLI 2.50 or later, run from the repo root. They target the existing web app, `cardgames-app-2026`.

### 1. Provision storage and email

```bash
RG=$(az webapp show --name cardgames-app-2026 --query resourceGroup -o tsv)
LOC=$(az webapp show --name cardgames-app-2026 --query location -o tsv)
PREFIX=cardarena<yourinitials>      # lowercase letters and digits; the Cosmos name must be globally unique

az deployment group create --resource-group "$RG" --name main \
  --template-file infra/main.bicep \
  --parameters namePrefix=$PREFIX location="$LOC" linkEmailDomain=false
```

Pass `location` explicitly. The resource group's own region can differ from the web app's (`cardgames-rg` is in East US, the app in Central India), and Cosmos DB sometimes has no capacity in busy regions like East US.

> **Current deployment:** prefix `cardarenaad`, Cosmos DB in Central India, Microsoft app registration "CardArena" (client ID `9e84bed7-b501-406a-bfb5-d9c6a4f11c5e`) in the Default Directory tenant. Its client secret expires two years after creation. When it does, run `az ad app credential reset --id <client id> --append --years 2` and update `MICROSOFT_CLIENT_SECRET`.

### 2. Verify the email domain

Sign-in emails come from your own domain (`emailDomainName`, by default `mail.ananddeshpande.in`), not from Azure's free managed domain. Email can't be sent until the domain is verified.

1. Print the DNS records Azure needs:

   ```bash
   az deployment group show --resource-group "$RG" --name main \
     --query properties.outputs.emailDnsRecords.value -o json
   ```

2. Add them at your DNS host. For `mail.ananddeshpande.in` in the `ananddeshpande.in` zone, the record names are relative to the zone:

   | Type | Name | Value |
   | --- | --- | --- |
   | TXT | `mail` | `ms-domain-verification=…` (from the output) |
   | TXT | `mail` | `v=spf1 include:spf.protection.outlook.com -all` |
   | CNAME | `selector1-azurecomm-prod-net._domainkey.mail` | `selector1-azurecomm-prod-net._domainkey.azurecomm.net` |
   | CNAME | `selector2-azurecomm-prod-net._domainkey.mail` | `selector2-azurecomm-prod-net._domainkey.azurecomm.net` |
   | TXT | `_dmarc.mail` | `v=DMARC1; p=none;` (optional, but helps delivery to Gmail and Outlook) |

3. Once the records resolve (usually minutes, sometimes a few hours), ask Azure to check them, then link the domain by deploying again without `linkEmailDomain=false`:

   ```bash
   for t in Domain SPF DKIM DKIM2; do
     az communication email domain initiate-verification --domain-name mail.ananddeshpande.in \
       --email-service-name $PREFIX-email --resource-group "$RG" --verification-type $t
   done
   az communication email domain show --domain-name mail.ananddeshpande.in \
     --email-service-name $PREFIX-email --resource-group "$RG" --query verificationStates   # all "Verified"

   az deployment group create --resource-group "$RG" --name main \
     --template-file infra/main.bicep --parameters namePrefix=$PREFIX location="$LOC"
   ```

### 3. Point the web app at them

```bash
az extension add --name communication --yes   # first time only

COSMOS=$(az cosmosdb keys list --name $PREFIX-cosmos --resource-group "$RG" \
  --type connection-strings --query "connectionStrings[0].connectionString" -o tsv)
ACS=$(az communication list-key --name $PREFIX-acs --resource-group "$RG" \
  --query primaryConnectionString -o tsv)
SENDER=$(az deployment group show --resource-group "$RG" --name main \
  --query properties.outputs.senderAddress.value -o tsv)
HOST=$(az webapp show --name cardgames-app-2026 --resource-group "$RG" --query defaultHostName -o tsv)

az webapp config appsettings set --name cardgames-app-2026 --resource-group "$RG" --settings \
  COSMOS_CONNECTION_STRING="$COSMOS" \
  ACS_CONNECTION_STRING="$ACS" \
  ACS_SENDER_ADDRESS="$SENDER" \
  AUTH_SIGNING_KEY="$(openssl rand -base64 32)" \
  PUBLIC_BASE_URL="https://$HOST"
```

`appsettings set` merges with the existing settings; nothing else is touched.

Email sign-in now works. Any setting change restarts the app, which ends games in progress, so make changes when nobody is playing.

> **Keep `AUTH_SIGNING_KEY` stable.** It signs every session cookie. Changing it signs everyone out, and any sign-in code still pending stops working.

### 4. Google sign-in

1. In [Google Cloud Console](https://console.cloud.google.com/), create or choose a project.
2. Open **APIs & Services → OAuth consent screen**:
   - set the user type to **External**,
   - enter the app name and support email,
   - add the scopes `openid`, `email` and `profile`,
   - **publish** the app. While it's in "Testing", only listed test users can sign in.
3. Open **Credentials → Create credentials → OAuth client ID** and choose **Web application**:
   - **Authorized redirect URI:** `https://<HOST>/api/auth/oauth/google/callback`. Add `http://localhost:3000/api/auth/oauth/google/callback` too, if you want local testing.
4. Store the client ID and secret on the web app:

   ```bash
   az webapp config appsettings set --name cardgames-app-2026 --resource-group "$RG" --settings \
     GOOGLE_CLIENT_ID="<client id>" GOOGLE_CLIENT_SECRET="<client secret>"
   ```

### 5. Microsoft sign-in

Register the app in a tenant you control, such as the default directory of a personal Azure subscription, not an employer's tenant.

1. In [Microsoft Entra admin center](https://entra.microsoft.com/), go to **App registrations → New registration**:
   - **Supported account types:** *Accounts in any organizational directory and personal Microsoft accounts*.
   - **Redirect URI:** platform **Web**, `https://<HOST>/api/auth/oauth/microsoft/callback`. Add the localhost one too, if wanted.
2. Under **Certificates & secrets → New client secret**, copy the secret's *value*. Note when it expires.
3. Under **Token configuration → Add optional claim → ID**, tick `email` and `xms_edov`.
   - `xms_edov` tells the server whether a work or school tenant has verified the email domain. Without it, work accounts still sign in, but they aren't linked to an existing account by email.
4. Store the application (client) ID and secret on the web app:

   ```bash
   az webapp config appsettings set --name cardgames-app-2026 --resource-group "$RG" --settings \
     MICROSOFT_CLIENT_ID="<application id>" MICROSOFT_CLIENT_SECRET="<secret value>"
   ```

### 6. Check it

`https://<HOST>/api/auth/config` should report `true` for each method you set up. Then open the site and use **Sign in** in the top-right corner of the lobby.

## Email sending limits

A custom domain starts with modest default limits per subscription. To raise them, open a support request for **Azure Communication Services Email: Sending Limits**. When a sign-in email can't be sent, the player sees a message suggesting Google or Microsoft instead.

The free Azure Managed Domain isn't used, because its limits are lower and can't be raised.

Check Microsoft's [service limits page](https://learn.microsoft.com/azure/communication-services/concepts/service-limits) for current figures.

## App settings reference

| Setting | Required for | Notes |
| --- | --- | --- |
| `AUTH_SIGNING_KEY` | any sign-in | 32+ random bytes, base64. Signs session cookies and hashes stored codes. |
| `COSMOS_CONNECTION_STRING` | any sign-in | |
| `COSMOS_DATABASE` | | Defaults to `cardgames`. |
| `ACS_CONNECTION_STRING`, `ACS_SENDER_ADDRESS` | email codes | |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google | |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | Microsoft | |
| `PUBLIC_BASE_URL` | Google, Microsoft | Origin used to build OAuth redirect URIs, e.g. `https://cardgames-app-2026-….azurewebsites.net`. Without it, the URI is built from the request's host, so set it when a custom domain is added. |

In production (App Service sets `WEBSITE_SITE_NAME`), sign-in turns on only once `AUTH_SIGNING_KEY` and `COSMOS_CONNECTION_STRING` are both set. Until then the site runs guest-only, as it did before.

To keep secrets out of plain app settings, store them in Key Vault and use Key Vault references (`@Microsoft.KeyVault(...)`). This needs a managed identity on the web app.

// CardArena sign-in: storage (Cosmos DB serverless) and email (Azure Communication
// Services, sending from your own domain). The existing App Service web app is NOT
// managed here: its settings are set with `az webapp config appsettings set`, which
// merges, rather than from this template, which would replace the whole list.
// See docs/sign-in-setup.md for the full walkthrough.
//
//   az deployment group create --resource-group <rg-of-the-web-app> --name main \
//     --template-file infra/main.bicep \
//     --parameters namePrefix=cardarena<initials> location=<web app region> linkEmailDomain=false
//
// Then add the DNS records from the `emailDnsRecords` output, verify the domain, and
// deploy again with linkEmailDomain=true (the default).

@description('Prefix for resource names. Cosmos account names are globally unique, so make it distinctive (lowercase letters and digits).')
@minLength(3)
@maxLength(20)
param namePrefix string

@description('Region for the Cosmos DB account. Pass the web app\'s region; the default is the resource group\'s, which may differ (cardgames-rg is East US, the app Central India).')
param location string = resourceGroup().location

@description('Where ACS stores email data at rest.')
param dataLocation string = 'India'

@description('Domain the sign-in emails are sent from. A subdomain keeps its SPF/DKIM records apart from the main domain\'s.')
param emailDomainName string = 'mail.ananddeshpande.in'

@description('Local part of the sender address: cardarena -> cardarena@<emailDomainName>.')
param senderUsername string = 'cardarena'

@description('Link the email domain to Communication Services. ACS refuses to link an unverified domain, so pass false on the first deploy and true once the DNS records verify.')
param linkEmailDomain bool = true

var cosmosAccountName = toLower('${namePrefix}-cosmos')
var emailServiceName = toLower('${namePrefix}-email')
var communicationServiceName = toLower('${namePrefix}-acs')

// ── Storage ──────────────────────────────────────────────────────────────────
// Serverless: billed per request unit used, nothing when idle. Sign-ins and match
// results are a few RUs each, so this costs pennies a month at this app's scale.

resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' = {
  name: cosmosAccountName
  location: location
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    capabilities: [{ name: 'EnableServerless' }]
    locations: [{ locationName: location, failoverPriority: 0 }]
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
    minimalTlsVersion: 'Tls12'
  }
}

resource database 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmos
  name: 'cardgames'
  properties: { resource: { id: 'cardgames' } }
}

resource usersContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: database
  name: 'users'
  properties: {
    resource: {
      id: 'users'
      partitionKey: { paths: ['/id'], kind: 'Hash' }
    }
  }
}

// Pending sign-in codes. defaultTtl -1 = "expire only items that set their own ttl";
// every code doc does, so Cosmos deletes them by itself.
resource codesContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: database
  name: 'codes'
  properties: {
    resource: {
      id: 'codes'
      partitionKey: { paths: ['/id'], kind: 'Hash' }
      defaultTtl: -1
    }
  }
}

// ── Email ────────────────────────────────────────────────────────────────────
// A customer-managed domain: you prove ownership and set up SPF/DKIM with DNS
// records (the `emailDnsRecords` output). Unlike the free Azure Managed Domain, it
// gets a proper sender address and sending limits that can be raised on request.

resource emailService 'Microsoft.Communication/emailServices@2023-04-01' = {
  name: emailServiceName
  location: 'global'
  properties: { dataLocation: dataLocation }
}

resource emailDomain 'Microsoft.Communication/emailServices/domains@2023-04-01' = {
  parent: emailService
  name: emailDomainName
  location: 'global'
  properties: {
    domainManagement: 'CustomerManaged'
    userEngagementTracking: 'Disabled'
  }
}

resource sender 'Microsoft.Communication/emailServices/domains/senderUsernames@2023-04-01' = {
  parent: emailDomain
  name: senderUsername
  properties: {
    username: senderUsername
    displayName: 'CardArena'
  }
}

resource communicationService 'Microsoft.Communication/communicationServices@2023-04-01' = {
  name: communicationServiceName
  location: 'global'
  properties: {
    dataLocation: dataLocation
    linkedDomains: linkEmailDomain ? [emailDomain.id] : []
  }
}

output cosmosAccountName string = cosmos.name
output communicationServiceName string = communicationService.name
output senderAddress string = '${senderUsername}@${emailDomainName}'
output emailDnsRecords object = emailDomain.properties.verificationRecords

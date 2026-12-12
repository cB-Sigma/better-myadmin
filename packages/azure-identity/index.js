// tedious requires these classes at load and constructs one only for the authentication types
// 'azure-active-directory-password', '…-msi-vm', '…-msi-app-service', '…-default' and
// '…-service-principal-secret', none of which the SQL Server engine offers.
function unsupported(name) {
  return class {
    constructor() {
      throw new Error(`${name} is not available in BetterMyAdmin`)
    }
  }
}
for (const name of [
  'UsernamePasswordCredential',
  'ManagedIdentityCredential',
  'DefaultAzureCredential',
  'ClientSecretCredential',
]) {
  exports[name] = unsupported(name)
}

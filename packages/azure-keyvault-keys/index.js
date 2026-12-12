// tedious requires these classes at load and constructs one only to unwrap a column encryption
// key held in Azure Key Vault, which the SQL Server engine does not do.
class Unsupported {
  constructor() {
    throw new Error('Azure Key Vault is not available in BetterMyAdmin')
  }
}
exports.CryptographyClient = Unsupported
exports.KeyClient = Unsupported

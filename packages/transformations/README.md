# @bettermyadmin/transformations

phpMyAdmin's browser display and input transformations as pure functions: the plugin catalogue, the option parser and what each plugin shows or stores. Nothing in it knows a database engine: a value goes in as text or bytes and HTML (or the stored value) comes out, so the MySQL pages and the engine-neutral pages use the same plugins.

| Export | phpMyAdmin source |
|---|---|
| `TRANSFORMATION_PLUGINS`, `getAvailableMimeTypes`, `findTransformationPlugin` | `Transformations::getAvailableMimeTypes`, `getPluginInstance` |
| `parseTransformationOptions`, `withDefaults`, `DEFAULT_TRANSFORMATIONS` | `Transformations::getOptions`, `$cfg['DefaultTransformations']` |
| `applyOutputTransformation`, `transformationNoWrap` | every `Plugins/Transformations/Output/*` and root plugin |
| `applyInputTransformation`, `isInputTransformation` | `Plugins/Transformations/Input/*` |

It moved here from `@bettermyadmin/mysql-types`, which still re-exports it for the MySQL pages. Its tests are that package's (`packages/mysql-types/test/transformations*.test.ts`), with fixtures from the real phpMyAdmin code.

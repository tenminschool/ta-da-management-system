// wrangler.jsonc bundles *.xlsx and *.xls files as binary modules.
declare module "*.xlsx" {
  const bytes: ArrayBuffer;
  export default bytes;
}

declare module "*.xls" {
  const bytes: ArrayBuffer;
  export default bytes;
}

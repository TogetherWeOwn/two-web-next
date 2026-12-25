declare module "*/.svelte-kit/cloudflare/_worker.js" {
  const adapter: Required<Pick<ExportedHandler<import("./env").JobsEnv>, "fetch">>;
  export default adapter;
}

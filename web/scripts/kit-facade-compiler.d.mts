export function compileKitFacade(
  adapterSource: string,
  options?: { productionCutover?: boolean },
): Promise<{
  output: string;
  adapterSha256: string;
  facadeSha256: string;
}>;

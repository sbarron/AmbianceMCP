/** MCP owns its default; importing the shared CLI runtime does not select Qwen. */
export function resolveMcpEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  const selected = env.AMBIANCE_LOCAL_PROFILE?.trim().toLowerCase();
  if (selected && selected !== 'default' && selected !== 'qwen3')
    throw new Error('Unknown local profile. Use default or qwen3.');
  env.AMBIANCE_LOCAL_PROFILE =
    selected || (env.USE_LOCAL_EMBEDDINGS === 'false' ? 'default' : 'qwen3');
  if (env.USE_LOCAL_EMBEDDINGS === undefined) env.USE_LOCAL_EMBEDDINGS = 'true';
  if (env.AMBIANCE_LOCAL_PROFILE === 'qwen3' && env.AMBIANCE_QWEN_IDLE_MS === undefined)
    env.AMBIANCE_QWEN_IDLE_MS = '300000';
  if (env.AMBIANCE_LOCAL_PROFILE === 'qwen3') env.AMBIANCE_QWEN_SEARCH ??= 'vector';
  return env;
}

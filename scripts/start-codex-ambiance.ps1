# Launch Codex in the caller's project using the MCP server built in this checkout.
$checkout = Split-Path $PSScriptRoot -Parent
$serverEntry = Join-Path $checkout 'dist/src/cli.js'
if (-not (Test-Path -LiteralPath $serverEntry -PathType Leaf)) {
    throw "Missing Ambiance MCP build at $serverEntry. Run npm run build in the AmbianceMCP checkout."
}

# TOML literal strings preserve Windows backslashes when passed through the npm shim.
function ConvertTo-TomlPath([string]$value) {
    if ($value.Contains("'")) { return (ConvertTo-Json $value -Compress) }
    return "'$value'"
}
$entry = ConvertTo-TomlPath $serverEntry
$runtimePath = $env:AMBIANCE_CLI_RUNTIME_PATH
if (-not $runtimePath) {
    $adjacentRuntime = Join-Path (Split-Path $checkout -Parent) 'AmbianceCLI/dist/src/runtime/api.js'
    if (Test-Path -LiteralPath $adjacentRuntime -PathType Leaf) { $runtimePath = $adjacentRuntime }
}
$settings = @()
if ($runtimePath) {
    $resolvedRuntime = (Resolve-Path -LiteralPath $runtimePath -ErrorAction Stop).ProviderPath
    $settings += "AMBIANCE_CLI_RUNTIME_PATH=$(ConvertTo-TomlPath $resolvedRuntime)"
}
$forward = @('AMBIANCE_LOCAL_PROFILE', 'USE_LOCAL_EMBEDDINGS', 'USE_LOCAL_STORAGE', 'AMBIANCE_QWEN_IDLE_MS',
    'AMBIANCE_PYTHON', 'AMBIANCE_QWEN_DEVICE', 'HF_HOME', 'HF_HUB_CACHE', 'TIKTOKEN_CACHE_DIR')
if ($env:AMBIANCE_MCP_TOOLS -eq 'ai') {
    if (-not $env:OPENAI_API_KEY) {
        throw 'The AI tools need OPENAI_API_KEY in this shell. In PowerShell 7, use: $env:OPENAI_API_KEY = Read-Host -MaskInput "OpenAI API key"'
    }
    $model = $env:OPENAI_BASE_MODEL
    if (-not $model) { $model = 'gpt-6-luna' }
    $effort = $env:OPENAI_REASONING_EFFORT
    if (-not $effort) { $effort = 'medium' }
    if ($model -cnotmatch '^[a-zA-Z0-9._:-]+$') { throw 'Invalid OpenAI model ID.' }
    if ($effort -cnotin @('none','low','medium','high','xhigh','max')) { throw 'Invalid OpenAI reasoning effort.' }
    $adviser = "AMBIANCE_MCP_TOOLS='ai',OPENAI_PROVIDER='openai',OPENAI_BASE_URL='https://api.openai.com/v1',OPENAI_BASE_MODEL='$model',OPENAI_MINI_MODEL='$model',OPENAI_REASONING_EFFORT='$effort'"
    $forward += 'OPENAI_API_KEY'
    $settings += "USE_OPENAI_EMBEDDINGS='false',$adviser"
}
$forwardNames = ($forward | ForEach-Object { "'$_'" }) -join ','
$server = "{command='node',args=[$entry],env_vars=[$forwardNames],env={$($settings -join ',')}}"
& codex -c "mcp_servers.ambiance=$server" @args
exit $LASTEXITCODE

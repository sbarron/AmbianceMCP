# Launch Codex in the caller's project using the MCP server built in this checkout.
$serverEntry = Join-Path (Split-Path $PSScriptRoot -Parent) 'dist/src/cli.js'
if (-not (Test-Path -LiteralPath $serverEntry -PathType Leaf)) {
    throw "Missing Ambiance MCP build at $serverEntry. Run npm run build in the AmbianceMCP checkout."
}

# TOML literal strings preserve Windows backslashes when passed through the npm shim.
$entry = "'$serverEntry'"
if ($serverEntry.Contains("'")) {
    $entry = ConvertTo-Json $serverEntry -Compress
}
$server = "{command='node',args=[$entry],env={USE_LOCAL_EMBEDDINGS='false'}}"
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
    $server = "{command='node',args=[$entry],env_vars=['OPENAI_API_KEY'],env={USE_LOCAL_EMBEDDINGS='false',USE_OPENAI_EMBEDDINGS='false',$adviser}}"
}
& codex -c "mcp_servers.ambiance=$server" @args
exit $LASTEXITCODE

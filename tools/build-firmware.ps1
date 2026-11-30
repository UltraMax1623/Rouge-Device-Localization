param(
    [string]$ArduinoCli = 'arduino-cli',
    [string]$Board = 'esp32:esp32:esp32',
    [ValidateSet('root', 'normal', 'both')][string]$Role = 'both'
)
$ErrorActionPreference = 'Stop'
$projectPath = Split-Path -Parent $PSScriptRoot
if ($Board -match ':PartitionScheme=' -or $Board.Split(':').Count -ne 3) {
    throw 'Pass the base board identifier, such as esp32:esp32:esp32 or esp32:esp32:esp32s3. This script selects the partition separately for each role.'
}
$sketches = if ($Role -eq 'root') { @('root_node') } elseif ($Role -eq 'normal') { @('normal_node') } else { @('root_node', 'normal_node') }
foreach ($sketch in $sketches) {
    $partition = if ($sketch -eq 'root_node') { 'huge_app' } else { 'default' }
    $fqbn = "${Board}:PartitionScheme=$partition"
    Write-Output "Building $sketch with $fqbn"
    $arguments = @('compile', '--fqbn', $fqbn, '--build-path', (Join-Path $projectPath ".build\http-$sketch-$partition"))
    $extraLibraries = Join-Path $projectPath '.build\deps'
    if (Test-Path -LiteralPath $extraLibraries) { $arguments += @('--libraries', $extraLibraries) }
    & $ArduinoCli @arguments (Join-Path $projectPath $sketch)
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

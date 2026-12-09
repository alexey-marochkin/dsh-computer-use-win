# Читает только локальный DPAPI PSCredential; пароль передаёт по закрытому каналу stdout.
param([Parameter(Mandatory=$true)][string]$CredentialFile)
$ErrorActionPreference = 'Stop'
try {
    if ($CredentialFile -notmatch '^[A-Za-z]:\\.+\.xml$') { exit 2 }
    $full = [IO.Path]::GetFullPath($CredentialFile)
    if ([IO.DriveInfo]::new($full.Substring(0, 3)).DriveType -ne [IO.DriveType]::Fixed) { exit 2 }
    # Проверяем цепочку от корня до файла, не разыменовывая точки повторной обработки.
    $cursor = $full.Substring(0, 3)
    foreach ($part in $full.Substring(3).Split('\')) {
        $cursor = [IO.Path]::Combine($cursor, $part)
        $entry = Get-Item -LiteralPath $cursor -Force
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
    }
    if ($entry -isnot [IO.FileInfo] -or $entry.Length -gt 16384) { exit 2 }
    $serialized = [IO.File]::ReadAllText($full)
    if ($serialized.Length -gt 16384) { exit 2 }
    # Проверяем сигнатуру DPAPI, чтобы не принять незашифрованный или AES-файл.
    $settings = [Xml.XmlReaderSettings]::new()
    $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit
    $settings.MaxCharactersInDocument = 16384
    $reader = [Xml.XmlReader]::Create([IO.StringReader]::new($serialized), $settings)
    try {
        $xml = [Xml.XmlDocument]::new()
        $xml.XmlResolver = $null
        $xml.Load($reader)
    } finally { $reader.Dispose() }
    $nodes = $xml.SelectNodes("//*[local-name()='SS']")
    if ($nodes.Count -ne 1 -or $nodes[0].GetAttribute('N') -cne 'Password' -or
        $nodes[0].InnerText -notmatch '^01000000d08c9ddf0115d1118c7a00c04fc297eb[0-9a-f]+$') { exit 3 }
    $credential = [Management.Automation.PSSerializer]::Deserialize($serialized)
    if ($credential -isnot [pscredential]) { exit 3 }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::Out.Write($credential.GetNetworkCredential().Password)
} catch { exit 4 }

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = $PSScriptRoot
$pkgPath = Join-Path $root 'package.json'
$pkg = Get-Content -Path $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json

$extId = $pkg.name
$version = $pkg.version
$publisher = $pkg.publisher
$displayName = $pkg.displayName
$description = $pkg.description

$vsixPath = Join-Path $root "$extId-$version.vsix"
if (Test-Path $vsixPath) {
    Remove-Item $vsixPath -Force
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$hasLicense = Test-Path (Join-Path $root 'LICENSE')
$hasChangelog = Test-Path (Join-Path $root 'CHANGELOG.md')
$licenseContentType = if ($hasLicense) { "`n  <Override PartName=`"/extension/LICENSE`" ContentType=`"text/plain`" />" } else { '' }

$contentTypesXml = @"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />$licenseContentType
</Types>
"@

$escapedDisplayName = [System.Security.SecurityElement]::Escape($displayName)
$escapedDescription = [System.Security.SecurityElement]::Escape($description)
$tags = if ($pkg.keywords) { [System.Security.SecurityElement]::Escape(($pkg.keywords -join ',')) } else { '' }
$categories = if ($pkg.categories) { [System.Security.SecurityElement]::Escape(($pkg.categories -join ',')) } else { 'Other' }
$mainRel = if ($pkg.main) { ($pkg.main -replace '^\.[\\/]+', '') -replace '\\', '/' } else { 'extension.js' }
$iconRel = if ($pkg.icon) { ($pkg.icon -replace '^\.[\\/]+', '') -replace '\\', '/' } else { '' }
$l10nRel = if ($pkg.l10n) { ($pkg.l10n -replace '^\.[\\/]+', '') -replace '\\', '/' } else { '' }
$hasIcon = [bool]($iconRel -and (Test-Path (Join-Path $root $iconRel)))
$iconElement = if ($hasIcon) { "`n    <Icon>extension/$iconRel</Icon>" } else { '' }
$iconAsset = if ($hasIcon) { "`n    <Asset Type=`"Microsoft.VisualStudio.Services.Icons.Default`" Path=`"extension/$iconRel`" Addressable=`"true`" />" } else { '' }
$licenseElement = if ($hasLicense) { "`n    <License>extension/LICENSE</License>" } else { '' }
$licenseAsset = if ($hasLicense) { "`n    <Asset Type=`"Microsoft.VisualStudio.Services.Content.License`" Path=`"extension/LICENSE`" Addressable=`"true`" />" } else { '' }
$changelogAsset = if ($hasChangelog) { "`n    <Asset Type=`"Microsoft.VisualStudio.Services.Content.Changelog`" Path=`"extension/CHANGELOG.md`" Addressable=`"true`" />" } else { '' }

$repoUrl = if ($pkg.repository -is [string]) { $pkg.repository } elseif ($pkg.repository.url) { $pkg.repository.url } else { '' }
$bugsUrl = if ($pkg.bugs -is [string]) { $pkg.bugs } elseif ($pkg.bugs.url) { $pkg.bugs.url } else { '' }
$homepageUrl = if ($pkg.homepage) { $pkg.homepage } else { '' }

$manifestProperties = @(
    "      <Property Id=`"Microsoft.VisualStudio.Code.Engine`" Value=`"$([System.Security.SecurityElement]::Escape($pkg.engines.vscode))`" />"
)
if ($repoUrl) {
    $escapedRepoUrl = [System.Security.SecurityElement]::Escape($repoUrl)
    $manifestProperties += "      <Property Id=`"Microsoft.VisualStudio.Services.Links.Source`" Value=`"$escapedRepoUrl`" />"
    $manifestProperties += "      <Property Id=`"Microsoft.VisualStudio.Services.Links.Getstarted`" Value=`"$escapedRepoUrl`" />"
    if ($repoUrl -match 'github\.com') {
        $manifestProperties += "      <Property Id=`"Microsoft.VisualStudio.Services.Links.GitHub`" Value=`"$escapedRepoUrl`" />"
    }
}
if ($bugsUrl) {
    $escapedBugsUrl = [System.Security.SecurityElement]::Escape($bugsUrl)
    $manifestProperties += "      <Property Id=`"Microsoft.VisualStudio.Services.Links.Support`" Value=`"$escapedBugsUrl`" />"
}
if ($homepageUrl) {
    $escapedHomepageUrl = [System.Security.SecurityElement]::Escape($homepageUrl)
    $manifestProperties += "      <Property Id=`"Microsoft.VisualStudio.Services.Links.Learn`" Value=`"$escapedHomepageUrl`" />"
}
$propertiesXml = $manifestProperties -join "`n"

$vsixManifestXml = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$extId" Version="$version" Publisher="$publisher" />
    <DisplayName>$escapedDisplayName</DisplayName>
    <Description xml:space="preserve">$escapedDescription</Description>
    <Tags>$tags</Tags>
    <Categories>$categories</Categories>
    <GalleryFlags>Public</GalleryFlags>$iconElement$licenseElement
    <Properties>
$propertiesXml
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />$changelogAsset$licenseAsset$iconAsset
  </Assets>
</PackageManifest>
"@

function Add-TextEntry {
    param(
        [System.IO.Compression.ZipArchive]$Archive,
        [string]$EntryName,
        [string]$Text
    )
    $entry = $Archive.CreateEntry($EntryName, [System.IO.Compression.CompressionLevel]::Optimal)
    $stream = $entry.Open()
    try {
        $writer = New-Object System.IO.StreamWriter($stream, $utf8NoBom)
        try {
            $writer.Write($Text)
        } finally {
            $writer.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

$zip = [System.IO.Compression.ZipFile]::Open($vsixPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    Add-TextEntry -Archive $zip -EntryName '[Content_Types].xml' -Text $contentTypesXml
    Add-TextEntry -Archive $zip -EntryName 'extension.vsixmanifest' -Text $vsixManifestXml

    $files = @(
        @{ Source = (Join-Path $root 'package.json'); Target = 'extension/package.json' },
        @{ Source = (Join-Path $root $mainRel); Target = "extension/$mainRel" },
        @{ Source = (Join-Path $root 'README.md'); Target = 'extension/README.md' }
    )

    $srcDir = Join-Path $root 'src'
    if (Test-Path $srcDir) {
        foreach ($srcFile in Get-ChildItem -Path $srcDir -Filter '*.js' -File -Recurse) {
            $relSrcPath = $srcFile.FullName.Substring($root.Length + 1) -replace '\\', '/'
            $files += @{ Source = $srcFile.FullName; Target = "extension/$relSrcPath" }
        }
    }

    if ($hasIcon) {
        $files += @{ Source = (Join-Path $root $iconRel); Target = "extension/$iconRel" }
    }

    $licensePath = Join-Path $root 'LICENSE'
    if (Test-Path $licensePath) {
        $files += @{ Source = $licensePath; Target = 'extension/LICENSE' }
    }

    $changelogPath = Join-Path $root 'CHANGELOG.md'
    if (Test-Path $changelogPath) {
        $files += @{ Source = $changelogPath; Target = 'extension/CHANGELOG.md' }
    }

    foreach ($nlsFile in Get-ChildItem -Path $root -Filter 'package.nls*.json' -File) {
        $files += @{ Source = $nlsFile.FullName; Target = "extension/$($nlsFile.Name)" }
    }

    if ($l10nRel) {
        $l10nDir = Join-Path $root $l10nRel
        if (Test-Path $l10nDir) {
            foreach ($l10nFile in Get-ChildItem -Path $l10nDir -Filter '*.json' -File) {
                $files += @{ Source = $l10nFile.FullName; Target = "extension/$l10nRel/$($l10nFile.Name)" }
            }
        }
    }

    foreach ($file in $files) {
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip,
            $file.Source,
            $file.Target,
            [System.IO.Compression.CompressionLevel]::Optimal
        ) | Out-Null
    }
} finally {
    $zip.Dispose()
}

Write-Output "VSIX creado: $vsixPath"

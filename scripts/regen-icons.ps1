# 从 logo.jpg 重新生成品牌图标
# 生成 build/icon.png (512x512) 和 build/icon.ico (多尺寸)
Add-Type -AssemblyName System.Drawing

$logoPath = Join-Path $PSScriptRoot '..\src\renderer\logo.jpg'
$buildDir = Join-Path $PSScriptRoot '..\build'
$pngPath = Join-Path $buildDir 'icon.png'
$icoPath = Join-Path $buildDir 'icon.ico'

if (-not (Test-Path $buildDir)) { New-Item -ItemType Directory -Path $buildDir -Force | Out-Null }

# 加载原始 logo
$srcImg = [System.Drawing.Image]::FromFile($logoPath)
Write-Host "logo.jpg: $($srcImg.Width)x$($srcImg.Height)"

# 生成 512x512 PNG
$pngBmp = New-Object System.Drawing.Bitmap(512, 512)
$pngGfx = [System.Drawing.Graphics]::FromImage($pngBmp)
$pngGfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$pngGfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$pngGfx.DrawImage($srcImg, 0, 0, 512, 512)
$pngBmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$pngGfx.Dispose()
$pngBmp.Dispose()
Write-Host "Generated: $pngPath (512x512 PNG)"

# 生成 ICO（包含多尺寸：16,32,48,64,128,256）
# ICO 文件格式：头部 + 目录条目 + 图像数据
$sizes = @(16, 32, 48, 64, 128, 256)
$iconImages = @()
foreach ($size in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $gfx.DrawImage($srcImg, 0, 0, $size, $size)
    $gfx.Dispose()
    # 转为 PNG 字节（ICO 支持 PNG 压缩格式）
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $iconImages += ,@{ Size = $size; Data = $ms.ToArray() }
    $ms.Dispose()
    $bmp.Dispose()
}
$srcImg.Dispose()

# 写入 ICO 文件
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
# ICO 头部（6 字节）
$bw.Write([UInt16]0)        # reserved
$bw.Write([UInt16]1)        # type = icon
$bw.Write([UInt16]$sizes.Count)  # 图像数量
# 目录条目（每个 16 字节）
$offset = 6 + 16 * $sizes.Count
foreach ($entry in $iconImages) {
    $s = $entry.Size
    $data = $entry.Data
    $bw.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))  # width
    $bw.Write([Byte]$(if ($s -ge 256) { 0 } else { $s }))  # height
    $bw.Write([Byte]0)        # color palette
    $bw.Write([Byte]0)        # reserved
    $bw.Write([UInt16]1)      # color planes
    $bw.Write([UInt16]32)     # bits per pixel
    $bw.Write([UInt32]$data.Length)  # image size
    $bw.Write([UInt32]$offset)       # image offset
    $offset += $data.Length
}
# 图像数据
foreach ($entry in $iconImages) {
    $bw.Write($entry.Data)
}
$bw.Dispose()
$fs.Dispose()
Write-Host "Generated: $icoPath (ICO with sizes: $($sizes -join ','))"

# 删除占位的 icon.svg（闪电图案，非品牌 logo）
$svgPath = Join-Path $buildDir 'icon.svg'
if (Test-Path $svgPath) {
    Remove-Item $svgPath -Force
    Write-Host "Deleted: $svgPath (placeholder lightning SVG removed)"
}
Write-Host "Done!"

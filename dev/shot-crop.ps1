param(
	[Parameter(Mandatory = $true)][string]$OutFile,
	[int]$X = 0,
	[int]$Y = 0,
	[int]$W = 0,
	[int]$H = 0,
	[int]$Scale = 1
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$full = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
$g = [System.Drawing.Graphics]::FromImage($full)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $full.Size)
$g.Dispose()
if ($W -eq 0) { $W = $vs.Width; $H = $vs.Height }
$cropped = $full.Clone(
	(New-Object System.Drawing.Rectangle $X, $Y, $W, $H),
	[System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$full.Dispose()
if ($Scale -ne 1) {
	$scaled = New-Object System.Drawing.Bitmap ($W * $Scale), ($H * $Scale)
	$g2 = [System.Drawing.Graphics]::FromImage($scaled)
	$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
	$g2.DrawImage($cropped, 0, 0, $W * $Scale, $H * $Scale)
	$g2.Dispose()
	$cropped.Dispose()
	$cropped = $scaled
}
$cropped.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
$cropped.Dispose()
Write-Output "saved $OutFile"
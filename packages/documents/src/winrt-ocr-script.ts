// Fixed script. Its only input is a JPEG rendered by the guarded PDF processor.
export const WINRT_OCR_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Foundation, ContentType=WindowsRuntime]
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (!$engine) { [Console]::WriteLine('{"kind":"unavailable"}'); exit 0 }
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
  $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation')
}
function AwaitResult($operation, [Type]$valueType) {
  $task = $asTask.MakeGenericMethod($valueType).Invoke($null, @($operation))
  $task.GetAwaiter().GetResult()
}
$stream = [IO.MemoryStream]::new($data, $false)
$randomStream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($stream)
$decoder = AwaitResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync(
  [Windows.Graphics.Imaging.BitmapDecoder]::JpegDecoderId, $randomStream
)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = AwaitResult ($decoder.GetSoftwareBitmapAsync(
  [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
  [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore
)) ([Windows.Graphics.Imaging.SoftwareBitmap])
$recognized = AwaitResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
if ($recognized.Lines.Count -gt 256) { [Console]::WriteLine('{"kind":"limited"}'); exit 0 }
$lines = @(foreach ($line in $recognized.Lines) {
  $left = [double]$bitmap.PixelWidth
  $top = [double]$bitmap.PixelHeight
  $right = 0.0
  $bottom = 0.0
  foreach ($word in $line.Words) {
    $box = $word.BoundingRect
    $left = [Math]::Min($left, $box.X)
    $top = [Math]::Min($top, $box.Y)
    $right = [Math]::Max($right, $box.X + $box.Width)
    $bottom = [Math]::Max($bottom, $box.Y + $box.Height)
  }
  if ($right -gt $left -and $bottom -gt $top) {
    @{ text = $line.Text; bounds = @($left, $top, $right, $bottom) }
  }
})
$output = @{
  kind = 'recognized'
  language = $engine.RecognizerLanguage.LanguageTag
  width = $bitmap.PixelWidth
  height = $bitmap.PixelHeight
  lines = $lines
}
[Console]::WriteLine(($output | ConvertTo-Json -Compress -Depth 5))
$bitmap.Dispose()
$randomStream.Dispose()
$stream.Dispose()
`;

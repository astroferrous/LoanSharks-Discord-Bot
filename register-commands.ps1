# Registers the /submit command in your Discord server. Run it once after creating the bot,
# and again only if the command's options change. It asks for the bot token; nothing is saved.
#
#   powershell -ExecutionPolicy Bypass -File .\register-commands.ps1 -ApplicationId 123... -ServerId 456...

param(
  [Parameter(Mandatory = $true)][string]$ApplicationId,
  [Parameter(Mandatory = $true)][string]$ServerId
)

$secure = Read-Host -Prompt 'Bot token (from the Bot page of the Discord Developer Portal)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))

$commands = @(
  @{
    name        = 'submit'
    description = 'Submit a drop for a bounty, with a screenshot'
    contexts    = @(0)   # servers only, not DMs
    options     = @(
      @{ type = 3;  name = 'bounty';     description = 'Which bounty this drop is for (start typing to search)'; required = $true; autocomplete = $true },
      @{ type = 11; name = 'screenshot'; description = 'Screenshot with the drop and the Wise Old Man passphrase visible'; required = $true },
      @{ type = 3;  name = 'note';       description = 'Anything the host should know (optional)'; required = $false; max_length = 200 }
    )
  }
)

$body = ConvertTo-Json -InputObject $commands -Depth 6
$uri = "https://discord.com/api/v10/applications/$ApplicationId/guilds/$ServerId/commands"
try {
  # Discord refuses requests (error 40333) unless the User-Agent starts with "DiscordBot".
  $result = Invoke-RestMethod -Method Put -Uri $uri -Headers @{ Authorization = "Bot $token" } -UserAgent 'DiscordBot (LoanSharks-Submissions, 1.0)' -ContentType 'application/json' -Body $body
  Write-Host "Registered: /$($result.name -join ', /') in server $ServerId." -ForegroundColor Green
} catch {
  Write-Host "Discord refused: $($_.Exception.Message)" -ForegroundColor Red
  if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
}

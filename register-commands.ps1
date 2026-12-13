# Registers the bot's commands in your Discord server. Run it once after creating the bot, and again
# whenever you switch between a team event and Coxmas. It asks for the bot token; nothing is saved.
#
#   Team events (Pirate Hunt, Landlords): /submit with a bounty
#     powershell -ExecutionPolicy Bypass -File .\register-commands.ps1 -ApplicationId 123... -ServerId 456...
#
#   Coxmas: /submit with a tile, and /link to set your RSN
#     powershell -ExecutionPolicy Bypass -File .\register-commands.ps1 -ApplicationId 123... -ServerId 456... -Event coxmas

param(
  [Parameter(Mandatory = $true)][string]$ApplicationId,
  [Parameter(Mandatory = $true)][string]$ServerId,
  [ValidateSet('teams', 'coxmas')][string]$Event = 'teams'
)

$secure = Read-Host -Prompt 'Bot token (from the Bot page of the Discord Developer Portal)' -AsSecureString
$token = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))

$screenshot = @{ type = 11; name = 'screenshot'; description = 'Screenshot with the drop and the Wise Old Man passphrase visible'; required = $true }
$note = @{ type = 3; name = 'note'; description = 'Anything the host should know (optional)'; required = $false; max_length = 200 }

if ($Event -eq 'coxmas') {
  $screenshot.description = 'Screenshot that shows the drop'
  $commands = @(
    @{
      name        = 'submit'
      description = 'Submit a drop for a Coxmas tile, with a screenshot'
      contexts    = @(0)   # servers only, not DMs
      options     = @(
        @{ type = 3; name = 'tile'; description = 'Which tile this drop is for (start typing to search)'; required = $true; autocomplete = $true },
        $screenshot, $note
      )
    },
    @{
      name        = 'link'
      description = 'Tell the bot your RSN, so your drops count on your board'
      contexts    = @(0)
      options     = @(
        @{ type = 3; name = 'rsn'; description = 'Your RSN, as it is on the Coxmas leaderboard (start typing to search)'; required = $true; autocomplete = $true }
      )
    }
  )
} else {
  $commands = @(
    @{
      name        = 'submit'
      description = 'Submit a drop for a bounty, with a screenshot'
      contexts    = @(0)   # servers only, not DMs
      options     = @(
        @{ type = 3; name = 'bounty'; description = 'Which bounty this drop is for (start typing to search)'; required = $true; autocomplete = $true },
        $screenshot, $note
      )
    }
  )
}

$body = ConvertTo-Json -InputObject $commands -Depth 6
$uri = "https://discord.com/api/v10/applications/$ApplicationId/guilds/$ServerId/commands"
try {
  # Discord refuses requests (error 40333) unless the User-Agent starts with "DiscordBot".
  $result = Invoke-RestMethod -Method Put -Uri $uri -Headers @{ Authorization = "Bot $token" } -UserAgent 'DiscordBot (LoanSharks-Submissions, 1.0)' -ContentType 'application/json' -Body $body
  Write-Host "Registered for $($Event): /$($result.name -join ', /') in server $ServerId." -ForegroundColor Green
} catch {
  Write-Host "Discord refused: $($_.Exception.Message)" -ForegroundColor Red
  if ($_.ErrorDetails.Message) { Write-Host $_.ErrorDetails.Message }
}

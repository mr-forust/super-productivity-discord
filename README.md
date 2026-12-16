# Discord Rich Presence for Super Productivity

Show the task you are tracking in Discord, with an elapsed timer or a focus countdown. Runs on Linux with the Super Productivity desktop app and Discord desktop.

**[Download the plugin ZIP](https://github.com/mr-forust/super-productivity-discord/releases/latest/download/discord-rich-presence.zip)**

## Install

1. Download `discord-rich-presence.zip` from Releases. Keep it zipped.
2. In Super Productivity 20.3.2 or newer, open **Settings → Plugins → Install from file** and choose the ZIP.
3. Enable **Discord Rich Presence** and approve Node.js execution. Start tracking a task.

The plugin uses the Node.js runtime bundled with Super Productivity. No separate installation, REST token, systemd unit or HTTP port is required. If you used the old bridge, stop it with `systemctl --user disable --now sp-discord.service`.

> [!IMPORTANT]
> Node execution grants the plugin permission to run code as your user. Review the [plugin](src/plugin.js) and [Discord worker](src/worker.js) before enabling it. The ZIP contains their plain JavaScript source.

## What people see

| Tracking state | Private mode (default) | Private mode off |
| --- | --- | --- |
| Tracking | Working · elapsed time | Task title · project and tags · elapsed time |
| Pomodoro or Countdown | Mode and countdown | Task title, mode, project, tags and countdown |
| Flowtime | Flowtime and elapsed time | Task title, Flowtime, project, tags and elapsed time |
| Break | Short or long break with timer | Same |
| Paused | Focus paused or Break paused | Same |
| Idle dialog | Away | Away |
| Finish Day | Finishing the day | Finishing the day |
| Stopped | Idle for 5 minutes, then hidden | Same |

Focus status includes preparation, cycle number for Pomodoro, overtime and completion. Pauses freeze elapsed time. The plugin reads the saved mode from Super Productivity's `FOCUS_MODE_MODE` preference. If unavailable, it shows a generic focus label until a mode event arrives.

Super Productivity fires `finishDay` before confirmation and final sync. Only today's summary triggers the status. It expires after about 20 seconds or when work resumes. Closing the app clears presence. Finishing an older day does not change your status.

Open the plugin settings to change **Private mode** or use a different **Discord Application ID**. The default ID is ready to use. Discord controls the app name and how timers appear. Check Discord's activity sharing settings if friends cannot see your status.

## How it works

The plugin listens to task changes and focus actions. It starts a small Node.js process to keep Discord's local IPC connection open. The displayed activity, optional idle deadline and application ID are written to a temporary user-only file in `/run/user/<uid>`. The process reconnects when Discord restarts, clears the activity on unload and exits after 32 seconds without a heartbeat if the app crashes.

Tested against Super Productivity 20.3.2 on Arch Linux with a native Discord client exposing `/run/user/<uid>/discord-ipc-0`. Web, mobile and isolated Flatpak environments are outside the tested setup.

If you enable the plugin mid-task, it detects ongoing tracking from successive time ticks. Elapsed time begins at detection. A focus countdown already in progress may require a new focus session. Focus action names are version-dependent.

## Build and test

Use Node.js 22+, zip and unzip.

```sh
./build.sh
node --test
```

Install `dist/discord-rich-presence.zip`. Tests use simulated plugin events and a local mock Discord socket. They do not publish activity.

## Maintainer workflow

An owner push to `main` or a manual run on `main` builds, tests and verifies the ZIP. Pull requests do not run on the self-hosted runner. Review changes before merging them.

To release, update the version in `manifest.json`, push the commit to `main` and wait for CI. Push a new `vMAJOR.MINOR.PATCH` tag on that commit. The workflow checks the version and ancestry, verifies the artifact checksum and publishes the ZIP to GitHub Releases. Only the publishing job has write access. Existing release tags cannot be moved or deleted.

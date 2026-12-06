# 🧭 Install guide

> **Goal:** Manifold running on a computer in your plant, opening in a browser, and starting again by
> itself after a reboot. No experience with a terminal is needed. Take the steps in order.

This page is the walk-through. The reference, with every detail and option, is
[Operations](Operations#running-as-a-service).

![The road map: a winding road with eight numbered stops, from getting a computer ready to Manifold running by itself. The numbers match the sections of this guide.](images/install/roadmap.svg)

The numbers in the picture are the section numbers below. Sections 9 to 12 are for later: where
the files are, backups, problems and what to do next.

Some words used on this page:

| Word | What it means here |
|---|---|
| Terminal | A window where you type a command and press Enter. On Windows it is called PowerShell |
| Command | One line of text you type (or paste) into the terminal |
| Release file | One compressed file that holds the whole program, ready to run |
| Token | A long password that Manifold asks for once in the browser |
| Service | A program that the computer starts by itself at boot and keeps running, with nobody logged in |
| Port | A numbered door on a computer. Manifold's web page is behind door 5000 |

---

## 1. Before you start

### What you need

- **A computer that stays on.** A spare PC, a mini-PC or a virtual machine (VM). Manifold only
  collects data while this computer is on.
- **An operating system from this list:**

  | System | Status |
  |---|---|
  | Linux with systemd (Ubuntu, Debian, Red Hat and most others) | The installer was checked with test tools and a rehearsal run, but has not yet run on a real system |
  | Windows | The installer has **not been tested on a real Windows machine yet** |
  | macOS | The installer has **not been tested on a real Mac yet** |
  | Anything that runs Docker | The Docker files were checked, but the image has not been built and run yet |

  The untested ones are written down in
  [Known issues](https://github.com/zbest1000/manifold/blob/main/docs/KNOWN-ISSUES.md). Try them on a
  test machine first.
- **Disk space.** The download is 9 MB (`.tar.gz`) or 12 MB (`.zip`), and 43 MB unpacked (measured for
  version 1.1.0). The installer makes a second copy, so count about 90 MB for Manifold. Node.js needs
  roughly 100 to 200 MB more (an estimate; it depends on the system). What grows over time is the data:
  message history, recordings and data waiting for a historian. **1 GB free is a comfortable start**
  (an estimate).
- **Memory.** A freshly started Manifold with nothing connected used about 145 MB here (one
  measurement on Linux). Each device protocol you use starts one more helper program, limited to
  512 MB each. **1 GB of free memory is enough to begin; plan 2 GB or more for a busy plant** (both are
  estimates, not tested limits).
- **A way to type commands on that computer.** A keyboard and screen, or remote access.
- **Permission to install software** on it (an administrator password).

### Where to put it on the network

![Where Manifold sits: plant equipment at the top (a PLC, a meter, an MQTT broker), the Manifold computer in the middle, people with web browsers at the bottom. Manifold only reads from the PLC and the meter, talks both ways with the broker, and shows a web page on port 5000 that asks for the token once.](images/install/network.svg)

Two rules:

1. **The Manifold computer must reach your equipment.** It connects out to your MQTT brokers, OPC UA
   servers, PLCs and meters. Put it on a network that can reach them.
2. **People must reach the Manifold computer.** They open its web page in a browser, on port 5000.

Manifold only reads from PLCs, meters and OPC UA servers. It cannot write to them. With an MQTT
broker it works both ways: it listens, and it can publish cleaned-up data back.

Do not put Manifold directly on the internet. Keep it inside your plant or office network.

### The one decision: which way to install

![Which way should I install: a Linux PC or VM leads to route A, the Linux service. A Windows PC leads to route B, the Windows task, not yet tested for real. A Mac leads to route C, the macOS service, not yet tested for real. Docker already installed leads to route D, Docker Compose. Just a first look on your own laptop leads to route E, try it now.](images/install/routes.svg)

| Route | Choose it when | Starts at boot | Needs Node.js |
|---|---|---|---|
| **A. Linux service** | You have a Linux PC or VM that stays on | Yes | Yes |
| **B. Windows** | You have a Windows PC that stays on | Yes | Yes |
| **C. macOS** | You have a Mac that stays on | Yes | Yes |
| **D. Docker Compose** | Docker is already installed and you know how to start it | Yes, with Docker | No |
| **E. Try it now** | You only want a first look, on your own laptop | No. It stops when you close the window | Yes |

Not sure? Start with **E** on your own laptop. It changes nothing on the computer, and you can
install properly later.

Write down the letter of your route. You need it in section 6.

---

## 2. Get Node.js

*Route D (Docker) does not need this. Go to [section 3](#3-download-the-release-file).*

Node.js is a free program that runs Manifold. Manifold needs **Node.js 20.19 or newer**.

1. Open <https://nodejs.org> in a browser.
2. Download the version marked **LTS** (long-term support).
   - **Windows:** take the **Windows Installer** (`.msi`). Run it and accept the defaults. It must be
     installed for all users, which is what this installer does.
   - **macOS:** take the **macOS Installer** (`.pkg`). Run it and accept the defaults.
   - **Linux:** install the `nodejs` package of your distribution, or follow
     <https://nodejs.org/en/download/package-manager>. It must be installed for the whole system.
     A Node.js inside your own home folder (for example from `nvm`) does not work for the service.
3. **Close the terminal if one is open, and open a new one.** A terminal that was already open does not
   know about the new program.
4. Check it:

   ```bash
   node --version
   ```

**You should see** one line with a version number, for example:

```text
v22.23.5
```

The first number must be 20 or more. If it is exactly 20, the second number must be 19 or more.

**If you see something else:**

- `command not found`, or `'node' is not recognized`: Node.js is not installed, or the terminal is an
  old one. Open a new terminal and try again.
- A number that is too low (for example `v18.19.1`): the Node.js from your Linux distribution is too
  old. Install the LTS version from nodejs.org instead.

---

## 3. Download the release file

> **If the Releases page is empty:** no release has been published yet. Then there is no release file
> and no Docker image to download. Someone with developer tools can build the release file from the
> source code: see
> [Releasing: release archives](https://github.com/zbest1000/manifold/blob/main/docs/RELEASING.md#release-archives).
> Or run Manifold from the source code: see the
> [README quick start](https://github.com/zbest1000/manifold#quick-start).

1. Open <https://github.com/zbest1000/manifold/releases> in a browser.
2. Find the newest release at the top. It has the label **Latest**.
3. Under it, find the list called **Assets**. Click the word **Assets** if the list is closed.
4. Click the file for your system:

   | Your system | File to click |
   |---|---|
   | Linux, macOS | `manifold-<version>.tar.gz` |
   | Windows | `manifold-<version>.zip` |

   `<version>` is a number such as `1.1.0`. This page uses `1.1.0` in its examples. Use the number of the
   file you downloaded.
5. Save it in your **Downloads** folder.

![Which file to download: a drawing of the Releases page. Under Assets, manifold-1.1.0.tar.gz is for Linux and macOS and manifold-1.1.0.zip is for Windows. SHA256SUMS is optional. The two Source code entries are crossed out.](images/install/download.svg)

**Do not download "Source code (zip)" or "Source code (tar.gz)".** Those hold the program's source
text for developers. They cannot run until a developer builds them.

The two release files hold the same program. Only the packing differs.

**The computer has no internet?** Download the file on another computer and carry it over on a USB
stick. Do the same with the Node.js installer.

### Optional: check that the download is complete

You can skip this. It proves the file was not damaged or changed on the way.

1. On the Releases page, also download `SHA256SUMS` into the same folder.
2. Open a terminal in that folder and run the line for your system:

   Linux:

   ```bash
   sha256sum -c SHA256SUMS --ignore-missing
   ```

   macOS:

   ```bash
   shasum -a 256 -c SHA256SUMS --ignore-missing
   ```

   Windows (PowerShell):

   ```text
   (Get-FileHash .\manifold-1.1.0.zip -Algorithm SHA256).Hash
   ```

**You should see**, on Linux and macOS:

```text
manifold-1.1.0.tar.gz: OK
```

On Windows you see a long line of letters and digits. Open `SHA256SUMS` in Notepad and compare it
with the line that ends in `.zip`. Capital or small letters do not matter.

If it says `FAILED`, or the letters differ: delete the file and download it again.

---

## 4. Unpack it and look inside

The release file is a packed folder. Unpack it first.

- **Windows:** right-click `manifold-1.1.0.zip`, choose **Extract All...**, then **Extract**.
- **Linux, macOS:** open a terminal and run these two commands, one after the other:

  ```bash
  cd ~/Downloads
  ```

  ```bash
  tar -xzf manifold-1.1.0.tar.gz
  ```

  `tar` prints nothing when it works.

You now have a folder named `manifold-1.1.0`.

![What is inside the folder manifold-1.1.0: INSTALL.txt is the short instructions, service holds the installers for linux, windows, macos and docker, bin starts Manifold by hand. manifold.env.example explains every setting. The folders server and client are the program and the web page, to leave as they are.](images/install/folder.svg)

| Item | What it is | Do you need it? |
|---|---|---|
| `INSTALL.txt` | The shortest instructions, as plain text | Good to read. It works without internet |
| `service/` | The installers: `linux`, `windows`, `macos`, `docker` | Yes, for routes A to D |
| `bin/` | Starts Manifold by hand: `manifold` (Linux, macOS), `manifold.cmd` (Windows) | Yes, for route E |
| `manifold.env.example` | A list of the common settings, each with an explanation | Later, when you change a setting |
| `server/`, `client/` | The program and its web page | Leave them as they are |
| `VERSION`, `LICENSE`, `CHANGELOG.md` | The version number, the licence, the list of changes | For reference |

On Windows, **Extract All** often makes a folder inside a folder with the same name. The right one is
the folder where you can see `INSTALL.txt`.

---

## 5. Create your access token

![The access token works like a key: the browser shows Manifold is locked, you type the token once and press Unlock. Without a token only the Manifold computer itself can open the page. With a token other computers can open it after entering the token.](images/install/token.svg)

**What it is.** The token is a long password. The browser asks for it once and then remembers it.

**Why it is needed.** Manifold is connected to live equipment, so it is closed by default:

- **Without a token**, Manifold answers only on the computer it runs on. No other computer can open it.
- **With a token**, other computers can open the page, and each person must enter the token once.

**Which routes make it for you:**

| Route | Who makes the token | Where it is stored |
|---|---|---|
| A. Linux service | The installer makes one and shows it **once**, at the end | `/etc/manifold/manifold.env` |
| B. Windows | The installer makes one and shows it **once**, at the end | `C:\ProgramData\Manifold\manifold.env` |
| C. macOS | The installer makes one and shows it **once**, at the end | `/usr/local/etc/manifold/manifold.env` |
| D. Docker Compose | **You** make one (below) | The file `.env` next to `compose.yml` |
| E. Try it now | None is needed on your own laptop | `manifold.env` in the unpacked folder, if you want one |

**Routes A, B and C:** you have nothing to do now. Go to [section 6](#6-install-and-start).

**Routes D and E: make a token.** Run one of these. Both print 64 letters and digits.

With Node.js:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Without Node.js, on Linux or macOS:

```bash
openssl rand -hex 32
```

Section 6 tells you where to put it.

**Keep the token secret.** Anyone who has it can change the configuration.

- Keep it in a password manager, or on paper in a locked place.
- Do not send it by e-mail or chat. Do not paste it into a web page other than Manifold's own.
- Do not put it in a web address.

A second, read-only token for people who only look is possible. See
[Operations: authentication and roles](Operations#authentication-and-roles).

---

## 6. Install and start

Go to the part with your letter: [A. Linux](#a-linux-service), [B. Windows](#b-windows),
[C. macOS](#c-macos), [D. Docker Compose](#d-docker-compose), [E. Try it now](#e-try-it-now).

### A. Linux service

This installs Manifold as a service: it starts at boot and restarts by itself.

1. Open a terminal.
2. Go into the unpacked folder:

   ```bash
   cd ~/Downloads/manifold-1.1.0
   ```

3. Optional rehearsal. This prints every step the installer would take and changes nothing:

   ```bash
   ./service/linux/install.sh --dry-run
   ```

4. Install. `sudo` runs the command as administrator and asks for your password. Nothing shows while
   you type the password; that is normal.

   ```bash
   sudo ./service/linux/install.sh
   ```

**You should see** this at the end (taken from a rehearsal run; your address and token differ):

```text
==> Waiting for Manifold to answer

Manifold 1.1.0 is running as the 'manifold' service.
  Open:      http://192.0.2.2:5000   (from this machine: http://localhost:5000)
  Token:     <64 letters and digits>
             The web page asks for it once. It is stored in /etc/manifold/manifold.env (readable by root only)
             and is not shown again: copy it now.
  Settings:  /etc/manifold/manifold.env   (then: sudo systemctl restart manifold)
  Data:      /var/lib/manifold
  Log:       journalctl -u manifold -f
```

5. **Copy the token now** and store it safely. Also note the address after `Open:`.

Lost the token later? This shows it again:

```bash
sudo grep MANIFOLD_AUTH_TOKEN /etc/manifold/manifold.env
```

**If you see something else:**

| You see | What to do |
|---|---|
| `install.sh: run me as root` | Put `sudo` in front of the command |
| `Permission denied` when starting `./service/linux/install.sh` | Run it as `sudo bash service/linux/install.sh` |
| `Node.js was not found` or `is too old` | Go back to [section 2](#2-get-nodejs) |
| `Node.js is installed under a home directory` | Install Node.js for the whole system ([section 2](#2-get-nodejs)) |
| `systemctl was not found` or `systemd is not running` | This Linux has no systemd. Use route D or E |
| `does not look like a Manifold release folder` | You are in the wrong folder, or you downloaded "Source code". See sections 3 and 4 |
| `Manifold did not become ready` | The lines above that message are Manifold's log. Look them up in [section 11](#11-if-something-goes-wrong) |

Next: [section 7](#7-open-it-in-your-browser).

### B. Windows

> **Not tested on a real Windows machine yet.** The scripts were written and reviewed line by line, but
> never run on Windows. Try this on a test machine first, and please report what happens.

This installs Manifold as a scheduled task named `Manifold`. It starts at boot and restarts by itself.

1. Click **Start** and type `PowerShell`.
2. Right-click **Windows PowerShell** and choose **Run as administrator**. Answer **Yes**.
3. Go into the unpacked folder (the one where you can see `INSTALL.txt`):

   ```text
   cd "$HOME\Downloads\manifold-1.1.0\manifold-1.1.0"
   ```

   If that fails with *Cannot find path*, open the folder in File Explorer, click the address bar,
   copy the path, and type `cd`, a space, and the path inside double quotes.
4. Allow scripts in this one PowerShell window. The permission ends when you close the window.

   ```text
   Set-ExecutionPolicy -Scope Process Bypass
   ```

5. Install:

   ```text
   .\service\windows\install.ps1
   ```

**You should see**, according to the script (not yet seen on a real machine):

```text
Manifold 1.1.0 is running (scheduled task 'Manifold', account NT AUTHORITY\LOCAL SERVICE).
  Open:      http://<address of this computer>:5000   (from this computer: http://localhost:5000)
  Token:     <64 letters and digits>
             The web page asks for it once. It is stored in C:\ProgramData\Manifold\manifold.env (administrators only)
             and is not shown again: copy it now.
  Settings:  C:\ProgramData\Manifold\manifold.env   (then: Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold)
  Data:      C:\ProgramData\Manifold\data
  Log:       C:\ProgramData\Manifold\logs\manifold.log
  Firewall:  to reach it from other computers, allow the port, for example:
             New-NetFirewallRule -DisplayName 'Manifold' -Direction Inbound -Protocol TCP -LocalPort 5000 -Action Allow
```

6. **Copy the token now** and store it safely.

Lost the token later? Open `C:\ProgramData\Manifold\manifold.env` with Notepad started as
administrator. The token is on the line that starts with `MANIFOLD_AUTH_TOKEN=`.

**If you see something else:**

| You see | What to do |
|---|---|
| `running scripts is disabled on this system` | Run step 4 again in the same window, then step 5 |
| `run me in PowerShell opened with "Run as administrator"` | Close the window and do steps 1 and 2 again |
| `Node.js was not found` | Go back to [section 2](#2-get-nodejs), then open a **new** PowerShell window |
| `Node.js is installed in your user profile` | Install Node.js with the installer from nodejs.org, for all users |
| `does not look like a Manifold release folder` | You are in the wrong folder (step 3), or you downloaded "Source code" |
| `Manifold did not become ready` | The lines above it are Manifold's log. Look them up in [section 11](#11-if-something-goes-wrong) |

Next: [section 7](#7-open-it-in-your-browser).

### C. macOS

> **Not tested on a real Mac yet.** The script was checked with test tools and a rehearsal run on
> Linux, but never run on macOS. Try this on a test machine first, and please report what happens.

1. Open **Terminal** (press Command and Space, type `Terminal`, press Enter).
2. Go into the unpacked folder:

   ```bash
   cd ~/Downloads/manifold-1.1.0
   ```

3. Optional rehearsal. This prints the steps and changes nothing:

   ```bash
   ./service/macos/install.sh --dry-run
   ```

4. Install. It asks for your password. Nothing shows while you type it.

   ```bash
   sudo ./service/macos/install.sh
   ```

**You should see**, according to the script (not yet seen on a real Mac):

```text
Manifold 1.1.0 is running (launchd daemon com.manifold.server).
  Open:      http://<address of this Mac>:5000   (from this Mac: http://localhost:5000)
  Token:     <64 letters and digits>
             The web page asks for it once. It is stored in /usr/local/etc/manifold/manifold.env and is not shown again: copy it now.
  Settings:  /usr/local/etc/manifold/manifold.env   (then: sudo launchctl kickstart -k system/com.manifold.server)
  Data:      /usr/local/var/manifold
  Log:       /usr/local/var/log/manifold/manifold.log
```

5. **Copy the token now** and store it safely.

Lost the token later? This shows it again:

```bash
sudo grep MANIFOLD_AUTH_TOKEN /usr/local/etc/manifold/manifold.env
```

Next: [section 7](#7-open-it-in-your-browser).

### D. Docker Compose

> The Docker files were checked, but the image has not been built and run yet (see
> [Known issues](https://github.com/zbest1000/manifold/blob/main/docs/KNOWN-ISSUES.md)). The image is
> published together with a release. If the Releases page is empty, the image does not exist yet.

You need Docker with the `docker compose` command, already working.

1. Open a terminal and go to the Docker folder inside the unpacked folder:

   ```bash
   cd ~/Downloads/manifold-1.1.0/service/docker
   ```

2. Make your own settings file from the example. On Linux and macOS:

   ```bash
   cp .env.example .env
   ```

   On Windows:

   ```text
   copy .env.example .env
   ```

3. Open the file `.env` in a text editor (Notepad is fine). Find the line `MANIFOLD_AUTH_TOKEN=`.
   Put the token from [section 5](#5-create-your-access-token) right after the `=`, with no spaces.
   Save the file.
4. Start it:

   ```bash
   docker compose up -d
   ```

5. Check it:

   ```bash
   docker compose ps
   ```

**You should see** one line for `manifold`. After about half a minute its STATUS contains `healthy`.

**As delivered, only this computer can open the page.** To let other computers in, open
`compose.yml` in a text editor and change the line

```text
      - "127.0.0.1:5000:5000"
```

to

```text
      - "5000:5000"
```

Then run `docker compose up -d` again.

**If you see something else:**

| You see | What to do |
|---|---|
| `set MANIFOLD_AUTH_TOKEN in .env (see .env.example)` | Step 3 was skipped, or the file is not named exactly `.env` |
| An error that the image cannot be found or pulled | No release is published yet, or this computer cannot reach `ghcr.io` |
| STATUS stays `unhealthy` or `Restarting` | Run `docker compose logs` and look the message up in [section 11](#11-if-something-goes-wrong) |

Next: [section 7](#7-open-it-in-your-browser).

### E. Try it now

This starts Manifold in the terminal window. It installs nothing. When you close the window,
Manifold stops.

1. Open a terminal and go into the unpacked folder.

   Linux, macOS:

   ```bash
   cd ~/Downloads/manifold-1.1.0
   ```

   Windows (PowerShell):

   ```text
   cd "$HOME\Downloads\manifold-1.1.0\manifold-1.1.0"
   ```

2. Optional: check that everything is in place, without starting.

   Linux, macOS:

   ```bash
   ./bin/manifold --check
   ```

   Windows:

   ```text
   bin\manifold.cmd --check
   ```

   **You should see** (the folder name differs on your computer):

   ```text
    OK   Node.js         v22.23.5
   WARN  access token    not set: Manifold will answer on this machine only (bin/manifold --print-token-help)
    OK   port            127.0.0.1:5000 is free
    OK   data directory  /home/you/Downloads/manifold-1.1.0/data (will be created)
    OK   web UI          built client found

   Would start: Manifold 1.1.0 on 127.0.0.1:5000, data directory /home/you/Downloads/manifold-1.1.0/data, no token (this machine only).
   All checks passed.
   ```

   The `WARN` line is expected here: you have not set a token.
3. Start it.

   Linux, macOS:

   ```bash
   ./bin/manifold
   ```

   Windows (not yet tested on a real Windows machine):

   ```text
   bin\manifold.cmd
   ```

**You should see** this, and then the terminal stays busy. That is correct: Manifold is running.

```text
Manifold 1.1.0 listening on 127.0.0.1:5000 (data directory /home/you/Downloads/manifold-1.1.0/data, pid 3568)

================================================================================
 NO ACCESS TOKEN IS SET: Manifold answers on THIS MACHINE ONLY (http://localhost:5000).
 Other computers cannot reach it until you set a token. To allow network access:
 ...
================================================================================
```

4. Leave the terminal open and go to [section 7](#7-open-it-in-your-browser).
5. To stop Manifold: click in the terminal and press **Ctrl** and **C** together.

Manifold keeps what you configure in the folder `data` inside the unpacked folder.

**To use a token with this route** (so that other computers can open the page): stop Manifold, then
make a settings file from the example.

Linux, macOS:

```bash
cp manifold.env.example manifold.env
```

Windows:

```text
copy manifold.env.example manifold.env
```

Open `manifold.env` in a text editor, put your token right after `MANIFOLD_AUTH_TOKEN=`, save, and
start Manifold again.

---

## 7. Open it in your browser

1. **On the Manifold computer itself**, open a browser and go to:

   ```text
   http://localhost:5000
   ```

2. **From another computer**, use the address the installer showed after `Open:`. It looks like
   `http://192.168.1.50:5000`, with the Manifold computer's own address in place of `192.168.1.50`.
   Type `http://` yourself; the address does not work with `https://`.
3. **If a token is set**, you see a page titled **Manifold is locked**, with one field, **Access
   token**, and a button, **Unlock**. Paste the token and press **Unlock**. The browser remembers it.
4. You now see the **Overview** page. On a new install it is empty: nothing is connected yet.

![The Overview page of a running demo plant (a new install starts empty)](images/overview.png)

**From this computer it works, from another one it does not?** Three usual causes:

- **No token is set.** Then Manifold answers on its own computer only ([section 5](#5-create-your-access-token)).
- **The firewall of the Manifold computer blocks port 5000.** Allow it:
  - Windows, in PowerShell as administrator (the installer shows this line too):

    ```text
    New-NetFirewallRule -DisplayName 'Manifold' -Direction Inbound -Protocol TCP -LocalPort 5000 -Action Allow
    ```

  - Linux with `ufw` (Ubuntu):

    ```bash
    sudo ufw allow 5000/tcp
    ```

  - Linux with `firewalld` (Red Hat, Fedora):

    ```bash
    sudo firewall-cmd --permanent --add-port=5000/tcp
    ```

    ```bash
    sudo firewall-cmd --reload
    ```

- **Docker route:** the page is open to this computer only until you change `compose.yml`
  ([route D](#d-docker-compose)).

The page uses plain `http`. On a network you do not trust, put a reverse proxy with HTTPS in front:
see [SECURITY.md](https://github.com/zbest1000/manifold/blob/main/SECURITY.md).

---

## 8. Make sure it survives a restart

*Routes A to D. Route E does not restart by itself.*

![What happens after a crash or a reboot: Manifold running becomes Manifold stopped after a crash, a power cut or a reboot. The service manager, which watches Manifold all the time, starts it again. Settings and data stay on disk, and connections come back by themselves.](images/install/restart.svg)

### The reboot test

1. Restart the Manifold computer.
2. Wait two minutes. Do not log in on it.
3. From another computer, open the Manifold address in a browser.

**You should see** the Manifold page again, without having started anything by hand.

Docker route: this only works when Docker itself starts at boot. Docker on a Linux server does.
Docker Desktop on Windows or macOS usually starts only after you log in.

### Is it running?

| Route | Command | What you should see |
|---|---|---|
| A. Linux | `systemctl status manifold` | A line with `active (running)`. Press `q` to leave |
| B. Windows | `Get-ScheduledTask Manifold` | `Running` in the State column |
| C. macOS | `sudo launchctl print system/com.manifold.server` | A line `state = running` |
| D. Docker | `docker compose ps` (in `service/docker`) | `healthy` in the STATUS column |

On any route you can also open this address in a browser on the Manifold computer:

```text
http://localhost:5000/ready
```

**You should see:**

```text
{"status":"ready","version":"1.1.0"}
```

### Where is the log?

The log is the list of messages Manifold writes while it runs. Look here first when something is wrong.

| Route | How to read it |
|---|---|
| A. Linux | `journalctl -u manifold -f` (press Ctrl and C to leave) |
| B. Windows | Open `C:\ProgramData\Manifold\logs\manifold.log` in Notepad |
| C. macOS | `sudo tail -n 50 /usr/local/var/log/manifold/manifold.log` |
| D. Docker | `docker compose logs -f` (in `service/docker`) |
| E. Try it now | The terminal window itself |

### What "it restarts by itself" means

- If Manifold stops for any reason, the service manager starts it again. On Linux and Windows the
  first retry comes after 2 seconds, with longer pauses (up to 60 seconds) while it keeps failing. On
  macOS there are at least 10 seconds between starts. It never gives up.
- After a reboot or a power cut, Manifold starts when the computer starts.
- **Your configuration is safe.** Every change you save is written to disk before the page confirms it.
- After a restart, Manifold reconnects to your brokers, servers and devices by itself.
- **What can be lost** in a power cut or a hard stop: the last seconds of data that were on their way
  to a historian and not yet written to disk. On Windows this applies to every stop of the task.

The full account is in
[Operations: what happens when it crashes or the power fails](Operations#what-happens-when-it-crashes-or-the-power-fails).

---

## 9. Where everything lives

![Where everything lives: four cabinets, for Linux, Windows, macOS and Docker, each with four drawers: app, settings, data and log. The same paths are in the table below.](images/install/places.svg)

| | App (the program) | Settings (holds the token) | Data (what Manifold remembers) | Log |
|---|---|---|---|---|
| **A. Linux** | `/opt/manifold` | `/etc/manifold/manifold.env` | `/var/lib/manifold` | `journalctl -u manifold` |
| **B. Windows** | `C:\Program Files\Manifold` | `C:\ProgramData\Manifold\manifold.env` | `C:\ProgramData\Manifold\data` | `C:\ProgramData\Manifold\logs\manifold.log` |
| **C. macOS** | `/usr/local/manifold` | `/usr/local/etc/manifold/manifold.env` | `/usr/local/var/manifold` | `/usr/local/var/log/manifold/manifold.log` |
| **D. Docker** | inside the image | `.env` next to `compose.yml` | the volume `manifold-data` | `docker compose logs` |
| **E. Try it now** | the unpacked folder | `manifold.env` in the unpacked folder (if you made one) | `data` in the unpacked folder | the terminal window |

- **App:** replaced at every upgrade. Never keep your own files there.
- **Settings:** a small text file. After changing it, restart Manifold:

  | Route | Restart command |
  |---|---|
  | A. Linux | `sudo systemctl restart manifold` |
  | B. Windows | `Stop-ScheduledTask Manifold; Start-ScheduledTask Manifold` |
  | C. macOS | `sudo launchctl kickstart -k system/com.manifold.server` |
  | D. Docker | `docker compose up -d` |

- **Data:** your brokers, devices, mappings, alert history and more. **This is what you back up.**
  It also holds passwords of your brokers and historians, so keep copies of it private.

After routes A, B and C the folder in Downloads is no longer needed. The installer copied the program.
Keep the release file in case you want to install again.

What each file in the data folder is: [Operations: data directory](Operations#data-directory).

---

## 10. Back up, upgrade, uninstall

### Back up

Copy two things: the **data folder** and the **settings file** from [section 9](#9-where-everything-lives).
Stop Manifold first, so that no file is half-written.

Linux (route A), one command after the other:

```bash
sudo systemctl stop manifold
```

```bash
sudo tar -czf manifold-backup.tar.gz /var/lib/manifold /etc/manifold
```

```bash
sudo systemctl start manifold
```

The file `manifold-backup.tar.gz` contains your token and your broker passwords. Store it somewhere
private, and not only on the Manifold computer.

Windows: stop the task (`Stop-ScheduledTask Manifold`), copy the folder `C:\ProgramData\Manifold`, start
the task (`Start-ScheduledTask Manifold`). Docker and restoring a backup:
[Operations: backup and restore](Operations#backup-and-restore).

### Upgrade

1. Make a backup (above).
2. Download and unpack the new release file (sections 3 and 4).
3. Go into the **new** folder in a terminal and run:

   | Route | Command |
   |---|---|
   | A. Linux | `sudo ./service/linux/install.sh --upgrade` |
   | B. Windows | `.\service\windows\install.ps1` (as administrator, after `Set-ExecutionPolicy -Scope Process Bypass`) |
   | C. macOS | `sudo ./service/macos/install.sh` |
   | D. Docker | In `compose.yml`, change the version number at the end of the `image:` line, then `docker compose up -d` |

Settings, token and data are kept. More: [Operations: upgrade](Operations#upgrade).

### Uninstall

| Route | Command | What it keeps |
|---|---|---|
| A. Linux | `sudo ./service/linux/install.sh --uninstall` (from an unpacked release folder) | Settings and data |
| B. Windows | `& 'C:\Program Files\Manifold\service\windows\uninstall.ps1'` (as administrator, after `Set-ExecutionPolicy -Scope Process Bypass`) | Settings, data and logs |
| C. macOS | `sudo ./service/macos/install.sh --uninstall` (from an unpacked release folder) | Settings and data |
| D. Docker | `docker compose down` (in `service/docker`) | The data volume |
| E. Try it now | Stop it with Ctrl and C, then delete the unpacked folder | Nothing |

To remove settings and data as well, add `--purge` on Linux and macOS, or `-Purge` on Windows.
**That deletes your configuration for good.** Make a backup first.

---

## 11. If something goes wrong

Look in the log first ([section 8](#where-is-the-log)). When Manifold cannot start, it writes one line
that begins with `[manifold] FATAL:` and says what to do. On Linux, `systemctl status manifold` also
shows a number after `status=`; that is the exit code in the table.

| What you see | What it means | What to do |
|---|---|---|
| `manifold: Node.js was not found` or `is too old` (exit code 8) | Node.js is missing or older than 20.19 | [Section 2](#2-get-nodejs). Then open a new terminal |
| `[manifold] FATAL: port 5000 is already in use` (exit code 3) | Another program, or a second Manifold, already uses port 5000 | Stop the other program. Or change `PORT=5000` in the settings file to a free number such as `5050`, restart, and use that number in the browser address |
| `[manifold] FATAL: permission denied listening on` (exit code 4) | The port number is below 1024. Those need special rights | Use a port of 1024 or more. The default 5000 is fine |
| `[manifold] FATAL: cannot listen on ...: the address ... does not belong to this machine` (exit code 4) | `MANIFOLD_HOST` in the settings file names an address this computer does not have | Remove that line, or set it to `0.0.0.0` |
| `[manifold] FATAL: cannot create the data directory` or `is not writable` (exit code 5) | Manifold may not write in its data folder, or the disk is full | Free disk space. On Linux: `sudo chown -R manifold:manifold /var/lib/manifold` |
| `[manifold] FATAL: another Manifold (pid ...) is already using the data directory` (exit code 6) | Two copies were started on the same data folder | Stop one. For example, stop the one in a terminal window (route E) before starting the service |
| `[manifold] FATAL:` with `profiles.json` in the message (exit code 7) | The configuration file is damaged or unreadable and no good copy was found | Restore your backup ([section 10](#10-back-up-upgrade-uninstall)). Manifold refuses to start empty on purpose |
| `[manifold] FATAL: MANIFOLD_PROXY ...` (also `MANIFOLD_NO_PROXY`, `MANIFOLD_PROXY_CA`; exit code 9) | The proxy setting in the settings file is not written correctly | Write it as `http://host:port` or `http://user:password@host:port`. The message says what is wrong. [Behind a proxy](Operations#behind-a-proxy) |
| A broker or historian on the internet shows `connect ETIMEDOUT`, `getaddrinfo ENOTFOUND` or stays **Connecting**, and other programs on this computer reach the internet only through a proxy | Your network allows outside connections only through a proxy, and Manifold has not been told about it | Add `MANIFOLD_PROXY=http://host:port` to the settings file and restart. Ask your IT department for the address. [Behind a proxy](Operations#behind-a-proxy) |
| An error that starts with `proxy ... refused the tunnel` or `proxy ... is unreachable` | Manifold asked the proxy and the proxy said no, or is not there | 407: check the user name and password in `MANIFOLD_PROXY`. 403: the proxy does not allow that host or port; ask IT, or use port 443 (`wss`). `is unreachable`: check the proxy address and port in `MANIFOLD_PROXY` |
| The page does not load at all, on the Manifold computer itself | Manifold is not running | Check [Is it running?](#is-it-running), then read the log |
| The page loads on the Manifold computer but not from another one | No token is set, or a firewall blocks port 5000, or (Docker) the port is open to this computer only | [Section 7](#7-open-it-in-your-browser) |
| The page says **Manifold is locked** and asks for a token | Normal. A token is set | Enter the token ([section 5](#5-create-your-access-token)). Lost it? Section 6 shows how to read it again for your route |
| The token is refused | A typing mistake, a space at the start or end, or the settings file was changed without a restart | Copy the token again from the settings file. Restart Manifold after changing that file |
| `Permission denied` (Linux, macOS) | The command needs administrator rights, or the script lost its "may run" mark while being copied | Put `sudo` in front. For a script, run it with `bash`, for example `sudo bash service/linux/install.sh` |
| `running scripts is disabled on this system` (Windows) | Windows blocks scripts by default | In the same PowerShell window: `Set-ExecutionPolicy -Scope Process Bypass`, then run the command again |
| A blue box **Windows protected your PC** (SmartScreen) | Windows warns about files that came from the internet. It may appear when you start `bin\manifold.cmd` from File Explorer | Check the download ([section 3](#optional-check-that-the-download-is-complete)). Then choose **More info**, **Run anyway**, or start it from PowerShell instead |
| macOS says a file **cannot be opened because it is from an unidentified developer** (Gatekeeper) | macOS warns about files from the internet. It may appear if you unpacked by double-clicking | Unpack with the `tar` command in Terminal ([section 4](#4-unpack-it-and-look-inside)) and start the script from Terminal |
| `does not look like a Manifold release folder` | Wrong folder, or you downloaded "Source code" | Sections 3 and 4 |
| A device stays **Stopped** with a message containing `blocked` | Manifold does not connect to devices on private plant addresses until you allow it | [Section 12](#12-next-steps), "Before you add a device" |

Problems after the install (no data, devices, mappings): [Troubleshooting](Troubleshooting).

The SmartScreen and Gatekeeper rows are what these systems usually do with downloaded files. They
were not reproduced here, because the Windows and macOS routes are not tested yet.

---

## 12. Next steps

Manifold is running and empty. Now connect it to your plant.

### Before you add a device

As delivered, Manifold refuses to connect its device drivers to private network addresses (the
ones starting with `10.`, `172.16.` to `172.31.`, or `192.168.`). Almost every PLC has such an
address. Allow it, on a network you trust:

1. Open the settings file from [section 9](#9-where-everything-lives) in a text editor, as
   administrator. On Linux:

   ```bash
   sudo nano /etc/manifold/manifold.env
   ```

2. Add this line at the end:

   ```text
   MANIFOLD_ALLOW_PRIVATE_TARGETS=1
   ```

3. Save (in `nano`: Ctrl and O, Enter, then Ctrl and X) and restart Manifold with the command from
   section 9.

Why this is off by default: [Operations: network safety](Operations#network-safety-egress-guard).

### Then

1. **Connect an MQTT broker:** [Getting started, step 1](Getting-Started#1-connect-a-broker).
2. **Add a device** (a PLC, a meter): [Getting started, step 2](Getting-Started#2-add-a-device).
3. **Map its tags** so they appear in your namespace: [Getting started, step 3](Getting-Started#3-map-the-tags-into-the-uns).
4. Learn your way around the screens: [User interface](User-Interface).
5. Running it for real: [Operations](Operations) has every setting, the security rules and the limits.

# Security

Claude Tasks can type into your Claude Code sessions, and its iPhone connection opens a small HTTP server on your Mac. If you find a way to reach the board or its sessions without the pairing key, or anything else that could hurt a user, please report it privately through GitHub's **Report a vulnerability** button on the Security tab rather than in a public issue.

How the iPhone connection is protected:
- It is off until the user turns it on, and then answers only on port 8787.
- Every request carries a random key that only the QR code holds; the key can be renewed in Settings, which unpairs every phone.
- The iPhone app connects only to local network and Tailscale addresses.
- On the local network the connection is plain HTTP, so someone on the same Wi-Fi who watches its traffic could read the key. Turn the iPhone connection on only on networks you trust, or use Tailscale, which encrypts everything. If you think the key leaked, make a new one in Settings, Connections.
- The data folder `~/.claude-tasks` holds your prompts and copies of your chats; the installer makes it readable only by you.

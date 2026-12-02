# Chat assistant: Oracle Cloud setup

This runs an open model on an Oracle Cloud Always Free virtual machine. regGap (on Render) sends chat
questions to it over HTTPS. The model server only accepts requests that carry the API key.

You need to do steps 1 to 3 yourself, because they need your Oracle account and a payment card for verification.

## 1. Create the Oracle account

- Sign up at cloud.oracle.com and choose a home region. You can't change it later, so pick the closest one available to you.
- Oracle asks for a card for verification. The Always Free resources below don't charge.

## 2. Create the virtual machine

Compute > Instances > Create instance:

- Image: Canonical Ubuntu 22.04 or 24.04 (Arm).
- Shape: VM.Standard.A1.Flex, 2 OCPU and 12 GB memory. This is the current Always Free allowance, so don't go above it.
- Networking: assign a public IPv4 address.
- SSH keys: upload your public key (or let Oracle generate one and save the private key).

## 3. Open the web ports

In the instance's subnet security list (Networking > Virtual cloud networks), add ingress rules:

- TCP port 80 from 0.0.0.0/0
- TCP port 443 from 0.0.0.0/0

Oracle's Ubuntu images also have a local firewall. On the VM run:

```
sudo iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
sudo netfilter-persistent save
```

If `netfilter-persistent` isn't installed, run `sudo apt install -y iptables-persistent` first.

## 4. Get a free domain name

HTTPS needs a domain name. Use DuckDNS (duckdns.org): sign in, create a subdomain such as
`yourname-llm`, and point it at the VM's public IP. Your address will look like `https://yourname-llm.duckdns.org`.

## 5. Install the tools on the VM

SSH in, then:

```
sudo apt update && sudo apt install -y build-essential cmake git curl
```

Install Caddy (it handles HTTPS certificates automatically) by following the install page for Ubuntu at caddyserver.com/docs/install.

## 6. Build the model server (llama.cpp)

```
cd ~
git clone https://github.com/ggml-org/llama.cpp
cd llama.cpp
cmake -B build
cmake --build build -j --config Release
```

The server program is then at `~/llama.cpp/build/bin/llama-server`.

## 7. Download a model

A small instruct model fits comfortably in 12 GB. Qwen2.5 1.5B Instruct is a good start. Check the
exact file name on its Hugging Face page (Qwen/Qwen2.5-1.5B-Instruct-GGUF) and pick the Q4_K_M file:

```
mkdir -p ~/models && cd ~/models
curl -L -o qwen.gguf "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/<exact-file-name>.gguf"
```

## 8. Create the API key

```
openssl rand -hex 32
```

Keep the output. It's the key regGap will send, and the value for `LLM_API_KEY` below.

## 9. Run the model as a service

Create `/etc/systemd/system/llm.service` (replace `ubuntu` with your user name and `YOUR_KEY` with the key):

```
[Unit]
Description=Local LLM server
After=network-online.target

[Service]
User=ubuntu
ExecStart=/home/ubuntu/llama.cpp/build/bin/llama-server -m /home/ubuntu/models/qwen.gguf --host 127.0.0.1 --port 8080 -c 4096 --api-key YOUR_KEY
Restart=always

[Install]
WantedBy=multi-user.target
```

Then:

```
sudo systemctl daemon-reload
sudo systemctl enable --now llm
```

## 10. Put HTTPS in front of it

Edit `/etc/caddy/Caddyfile` so it contains only this (use your DuckDNS address):

```
yourname-llm.duckdns.org {
    reverse_proxy 127.0.0.1:8080
}
```

Then `sudo systemctl reload caddy`. Caddy gets the certificate on its own within a minute or two.

## 11. Test it

```
curl https://yourname-llm.duckdns.org/v1/chat/completions \
  -H "Authorization: Bearer YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"Say hello in one line."}]}'
```

You should get a JSON reply with a `choices` list.

## 12. Connect regGap on Render

In the regGap service on Render, open Environment and add:

- `LLM_URL` = `https://yourname-llm.duckdns.org`
- `LLM_API_KEY` = the key from step 8

Save, and Render redeploys. The chat button then appears on every page once you're logged in.

## Notes

- The model answers slowly on this kind of CPU, so expect several seconds per reply.
- The VM stays on. If the model stops answering, check `sudo systemctl status llm` and `sudo systemctl status caddy` on the VM.
- Only the key stops strangers from using the model. Don't put the key in the browser code. regGap sends it from the server only.

#!/usr/bin/env python3
"""Move a hostname to a new service on an existing Cloudflare Tunnel.

Reads everything from the environment (see examples/env.example):

  CF_API_TOKEN, CF_ACCOUNT_ID, CF_TUNNEL_ID, CF_ZONE_ID, CF_TUNNEL_CNAME,
  HOME_HOST, HOME_OLD_HOST, NEW_SERVICE, OLD_SERVICE

  --dry-run            print the planned ingress diff, change nothing
  --apply              back up the current config, then PUT the new one
  --rollback <file>    PUT a previously saved backup back
"""
import argparse
import datetime
import json
import os
import sys
import urllib.request

API = "https://api.cloudflare.com/client/v4"


def env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit("missing env var: " + name)
    return value


class Cloudflare:
    def __init__(self, token):
        self.token = token

    def call(self, method, path, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(
            API + path,
            data=data,
            method=method,
            headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        if not payload.get("success"):
            sys.exit("cloudflare error: %s" % json.dumps(payload.get("errors")))
        return payload["result"]


def tunnel_path():
    return "/accounts/%s/cfd_tunnel/%s/configurations" % (env("CF_ACCOUNT_ID"), env("CF_TUNNEL_ID"))


def plan(rules, home_host, new_service, home_old_host, old_service):
    """Repoint home_host, append home_old_host, keep everything else, 404 last."""
    body = [r for r in rules if r.get("service") != "http_status:404"]
    out = []
    for rule in body:
        if rule.get("hostname") == home_host:
            out.append(dict(rule, service=new_service))
        else:
            out.append(rule)
    if not any(r.get("hostname") == home_old_host for r in out):
        out.append({"hostname": home_old_host, "service": old_service})
    out.append({"service": "http_status:404"})
    return out


def show(label, rules):
    print(label)
    for rule in rules:
        print("  %-32s -> %s" % (rule.get("hostname") or "(catch-all)", rule.get("service")))


def ensure_dns(cf, name, cname, zone_id):
    found = cf.call("GET", "/zones/%s/dns_records?name=%s" % (zone_id, name))
    if found:
        record = found[0]
        state = "proxied" if record.get("proxied") else "not proxied"
        print("dns: %s exists -> %s (%s), leaving it alone" % (name, record.get("content"), state))
        return
    cf.call("POST", "/zones/%s/dns_records" % zone_id, {
        "type": "CNAME",
        "name": name,
        "content": cname,
        "proxied": True,
        "ttl": 1,
    })
    print("dns: created %s -> %s (proxied)" % (name, cname))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    group = ap.add_mutually_exclusive_group(required=True)
    group.add_argument("--dry-run", action="store_true", help="print the planned change")
    group.add_argument("--apply", action="store_true", help="back up, then apply")
    group.add_argument("--rollback", metavar="BACKUP", help="restore a saved ingress backup")
    args = ap.parse_args()

    cf = Cloudflare(env("CF_API_TOKEN"))
    path = tunnel_path()
    current = cf.call("GET", path)["config"]

    if args.rollback:
        with open(args.rollback, encoding="utf-8") as f:
            backup = json.load(f)
        cf.call("PUT", path, {"config": backup["config"]})
        print("rolled back to %s" % args.rollback)
        show("ingress now:", backup["config"].get("ingress", []))
        return

    home_host = env("HOME_HOST")
    home_old_host = env("HOME_OLD_HOST")
    rules = plan(current.get("ingress", []), home_host, env("NEW_SERVICE"),
                 home_old_host, env("OLD_SERVICE"))
    show("current ingress:", current.get("ingress", []))
    show("planned ingress:", rules)

    if args.dry_run:
        print("dry run: nothing changed")
        return

    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    os.makedirs("backup", exist_ok=True)
    backup_path = os.path.join("backup", "ingress-%s.json" % stamp)
    with open(backup_path, "w", encoding="utf-8") as f:
        json.dump({"saved_at": datetime.datetime.now().isoformat(timespec="seconds"),
                   "config": current}, f, indent=2)
    print("backup: %s" % backup_path)

    cf.call("PUT", path, {"config": {"ingress": rules}})
    print("tunnel ingress updated")
    ensure_dns(cf, home_old_host, env("CF_TUNNEL_CNAME"), env("CF_ZONE_ID"))
    print("rollback with: python3 tunnel_cutover.py --rollback %s" % backup_path)


if __name__ == "__main__":
    main()

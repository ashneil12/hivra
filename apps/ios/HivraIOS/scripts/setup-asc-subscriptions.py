#!/usr/bin/env python3
"""
Idempotently provision Hivra's App Store Connect Subscription Group,
auto-renewable subscriptions, en-US localizations, USD pricing, and
7-day free introductory offers via the official App Store Connect API v1.

Zero third-party Python dependencies (uses stdlib + macOS openssl).

Required env vars:
  ASC_KEY_PATH   Path to AuthKey_<KEYID>.p8
  ASC_KEY_ID     App Store Connect API Key ID
  ASC_ISSUER_ID  App Store Connect API Issuer ID

Optional env vars:
  BUNDLE_ID      Defaults to cloud.hivra.app
"""

import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = "https://api.appstoreconnect.apple.com"
GROUP_REF_NAME = "Hivra Plans"

PLANS = [
    {
        "productId": "cloud.hivra.pro.monthly",
        "referenceName": "Pro Monthly",
        "subscriptionPeriod": "ONE_MONTH",
        "groupLevel": 1,
        "usdPrice": "29.99",
        "displayName": "Hivra Pro Monthly",
        "description": "One always-on AI specialist with private workspace.",
    },
    {
        "productId": "cloud.hivra.pro.yearly",
        "referenceName": "Pro Yearly",
        "subscriptionPeriod": "ONE_YEAR",
        "groupLevel": 1,
        "usdPrice": "289.99",
        "displayName": "Hivra Pro Yearly",
        "description": "One always-on AI specialist, billed annually.",
    },
    {
        "productId": "cloud.hivra.power.monthly",
        "referenceName": "Power Monthly",
        "subscriptionPeriod": "ONE_MONTH",
        "groupLevel": 2,
        "usdPrice": "79.99",
        "displayName": "Hivra Power Monthly",
        "description": "Up to five always-on AI specialists in parallel.",
    },
    {
        "productId": "cloud.hivra.power.yearly",
        "referenceName": "Power Yearly",
        "subscriptionPeriod": "ONE_YEAR",
        "groupLevel": 2,
        "usdPrice": "769.99",
        "displayName": "Hivra Power Yearly",
        "description": "Up to five always-on AI specialists, billed yearly.",
    },
]


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def der_to_raw_es256(der: bytes) -> bytes:
    """Convert an ASN.1 DER-encoded ECDSA signature to 64-byte raw (R || S)."""
    idx = 0
    if der[idx] != 0x30:
        raise ValueError("Invalid DER signature header")
    idx += 1
    length = der[idx]
    idx += 1
    if length & 0x80:
        idx += length & 0x7F

    def read_int(pos: int):
        if der[pos] != 0x02:
            raise ValueError("Invalid DER integer tag")
        pos += 1
        ilen = der[pos]
        pos += 1
        val = der[pos : pos + ilen]
        pos += ilen
        val = val.lstrip(b"\x00")
        if len(val) > 32:
            raise ValueError("ECDSA component larger than 32 bytes")
        return val.rjust(32, b"\x00"), pos

    r, idx = read_int(idx)
    s, idx = read_int(idx)
    return r + s


def make_jwt(key_path: str, key_id: str, issuer_id: str) -> str:
    now = int(time.time())
    header = {"alg": "ES256", "kid": key_id, "typ": "JWT"}
    payload = {
        "iss": issuer_id,
        "iat": now,
        "exp": now + 1200,
        "aud": "appstoreconnect-v1",
    }
    signing_input = (
        b64url(json.dumps(header, separators=(",", ":")).encode())
        + "."
        + b64url(json.dumps(payload, separators=(",", ":")).encode())
    )
    proc = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", key_path],
        input=signing_input.encode("ascii"),
        capture_output=True,
        check=True,
    )
    sig = der_to_raw_es256(proc.stdout)
    return f"{signing_input}.{b64url(sig)}"


class ASCClient:
    def __init__(self, token: str):
        self.token = token

    def request(self, method: str, url_or_path: str, body=None):
        url = url_or_path if url_or_path.startswith("http") else BASE_URL + url_or_path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"ASC {method} {url} failed ({e.code}): {err_body}") from e


def ensure_group(client: ASCClient, app_id: str) -> str:
    existing = client.request("GET", f"/v1/apps/{app_id}/subscriptionGroups?limit=50")
    for grp in existing.get("data", []):
        if grp["attributes"].get("referenceName") == GROUP_REF_NAME:
            group_id = grp["id"]
            print(f"[ok] Found subscription group '{GROUP_REF_NAME}' ({group_id})")
            ensure_group_localization(client, group_id)
            return group_id

    created = client.request(
        "POST",
        "/v1/subscriptionGroups",
        {
            "data": {
                "type": "subscriptionGroups",
                "attributes": {"referenceName": GROUP_REF_NAME},
                "relationships": {
                    "app": {"data": {"type": "apps", "id": app_id}},
                },
            }
        },
    )
    group_id = created["data"]["id"]
    print(f"[created] Subscription group '{GROUP_REF_NAME}' ({group_id})")
    ensure_group_localization(client, group_id)
    return group_id


def ensure_group_localization(client: ASCClient, group_id: str):
    locs = client.request(
        "GET", f"/v1/subscriptionGroups/{group_id}/subscriptionGroupLocalizations"
    )
    for loc in locs.get("data", []):
        if loc["attributes"].get("locale") == "en-US":
            return
    client.request(
        "POST",
        "/v1/subscriptionGroupLocalizations",
        {
            "data": {
                "type": "subscriptionGroupLocalizations",
                "attributes": {
                    "locale": "en-US",
                    "name": GROUP_REF_NAME,
                    "customAppName": "Hivra",
                },
                "relationships": {
                    "subscriptionGroup": {
                        "data": {"type": "subscriptionGroups", "id": group_id}
                    }
                },
            }
        },
    )
    print(f"[created] Group localization en-US for {group_id}")


def fetch_all_territories(client: ASCClient) -> list:
    ids = []
    url = "/v1/territories?limit=200"
    while url:
        page = client.request("GET", url)
        for item in page.get("data", []):
            ids.append(item["id"])
        url = page.get("links", {}).get("next")
    return sorted(set(ids))


def ensure_subscription(client: ASCClient, group_id: str, plan: dict, territory_ids: list) -> str:
    existing = client.request(
        "GET", f"/v1/subscriptionGroups/{group_id}/subscriptions?limit=50"
    )
    sub_id = None
    for sub in existing.get("data", []):
        if sub["attributes"].get("productId") == plan["productId"]:
            sub_id = sub["id"]
            print(f"[ok] Found subscription {plan['productId']} ({sub_id})")
            break

    if sub_id is None:
        created = client.request(
            "POST",
            "/v1/subscriptions",
            {
                "data": {
                    "type": "subscriptions",
                    "attributes": {
                        "name": plan["referenceName"],
                        "productId": plan["productId"],
                        "subscriptionPeriod": plan["subscriptionPeriod"],
                        "groupLevel": plan["groupLevel"],
                        "familySharable": False,
                    },
                    "relationships": {
                        "group": {
                            "data": {"type": "subscriptionGroups", "id": group_id}
                        }
                    },
                }
            },
        )
        sub_id = created["data"]["id"]
        print(f"[created] Subscription {plan['productId']} ({sub_id})")

    ensure_subscription_localization(client, sub_id, plan)
    ensure_subscription_availability(client, sub_id, plan, territory_ids)
    ensure_subscription_price(client, sub_id, plan)
    ensure_intro_offer(client, sub_id, plan)
    return sub_id


def ensure_subscription_availability(
    client: ASCClient, sub_id: str, plan: dict, territory_ids: list
):
    try:
        client.request("GET", f"/v1/subscriptions/{sub_id}/subscriptionAvailability")
        print(f"[ok] Availability already configured for {plan['productId']}")
        return
    except RuntimeError as e:
        if "(404)" not in str(e):
            raise

    client.request(
        "POST",
        "/v1/subscriptionAvailabilities",
        {
            "data": {
                "type": "subscriptionAvailabilities",
                "attributes": {"availableInNewTerritories": True},
                "relationships": {
                    "subscription": {"data": {"type": "subscriptions", "id": sub_id}},
                    "availableTerritories": {
                        "data": [{"type": "territories", "id": t} for t in territory_ids]
                    },
                },
            }
        },
    )
    print(
        f"[created] Subscription availability ({len(territory_ids)} territories) for {plan['productId']}"
    )


def ensure_subscription_localization(client: ASCClient, sub_id: str, plan: dict):
    locs = client.request("GET", f"/v1/subscriptions/{sub_id}/subscriptionLocalizations")
    for loc in locs.get("data", []):
        if loc["attributes"].get("locale") == "en-US":
            return
    client.request(
        "POST",
        "/v1/subscriptionLocalizations",
        {
            "data": {
                "type": "subscriptionLocalizations",
                "attributes": {
                    "locale": "en-US",
                    "name": plan["displayName"],
                    "description": plan["description"],
                },
                "relationships": {
                    "subscription": {"data": {"type": "subscriptions", "id": sub_id}}
                },
            }
        },
    )
    print(f"[created] Localization en-US for {plan['productId']}")


def find_usa_price_point(client: ASCClient, sub_id: str, target_price: str) -> str:
    url = f"/v1/subscriptions/{sub_id}/pricePoints?filter[territory]=USA&limit=200"
    while url:
        page = client.request("GET", url)
        for pp in page.get("data", []):
            if pp["attributes"].get("customerPrice") == target_price:
                return pp["id"]
        url = page.get("links", {}).get("next")
    raise RuntimeError(
        f"Could not find USA subscriptionPricePoint for ${target_price} on {sub_id}"
    )


def ensure_subscription_price(client: ASCClient, sub_id: str, plan: dict):
    existing = client.request(
        "GET", f"/v1/subscriptions/{sub_id}/prices?filter[territory]=USA&limit=10"
    )
    if existing.get("data"):
        print(f"[ok] Price already configured for {plan['productId']}")
        return

    pp_id = find_usa_price_point(client, sub_id, plan["usdPrice"])
    # Fetch equalized price points for all territories so every storefront gets initial pricing.
    eq_url = f"/v1/subscriptionPricePoints/{pp_id}/equalizations?include=territory&limit=200"
    points = [(pp_id, "USA")]
    while eq_url:
        page = client.request("GET", eq_url)
        for item in page.get("data", []):
            terr_id = (
                item.get("relationships", {})
                .get("territory", {})
                .get("data", {})
                .get("id")
            )
            if terr_id:
                points.append((item["id"], terr_id))
        eq_url = page.get("links", {}).get("next")

    price_refs = []
    included = []
    for idx, (pt_id, terr_id) in enumerate(points):
        local_id = f"${{price-{idx}}}"
        price_refs.append({"type": "subscriptionPrices", "id": local_id})
        included.append(
            {
                "type": "subscriptionPrices",
                "id": local_id,
                "attributes": {"preserveCurrentPrice": False},
                "relationships": {
                    "subscriptionPricePoint": {
                        "data": {"type": "subscriptionPricePoints", "id": pt_id}
                    },
                    "territory": {"data": {"type": "territories", "id": terr_id}},
                },
            }
        )

    client.request(
        "PATCH",
        f"/v1/subscriptions/{sub_id}",
        {
            "data": {
                "type": "subscriptions",
                "id": sub_id,
                "relationships": {"prices": {"data": price_refs}},
            },
            "included": included,
        },
    )
    print(
        f"[created] Initial pricing (${plan['usdPrice']} USA + {len(points) - 1} equalized territories) for {plan['productId']}"
    )


def ensure_intro_offer(client: ASCClient, sub_id: str, plan: dict):
    existing = client.request(
        "GET", f"/v1/subscriptions/{sub_id}/introductoryOffers?limit=10"
    )
    if existing.get("data"):
        print(f"[ok] Intro offer already configured for {plan['productId']}")
        return

    client.request(
        "POST",
        "/v1/subscriptionIntroductoryOffers",
        {
            "data": {
                "type": "subscriptionIntroductoryOffers",
                "attributes": {
                    "duration": "ONE_WEEK",
                    "offerMode": "FREE_TRIAL",
                    "numberOfPeriods": 1,
                },
                "relationships": {
                    "subscription": {"data": {"type": "subscriptions", "id": sub_id}},
                    "territory": {"data": {"type": "territories", "id": "USA"}},
                },
            }
        },
    )
    print(f"[created] 1-week FREE_TRIAL intro offer (USA) for {plan['productId']}")


def main():
    key_path = os.environ.get("ASC_KEY_PATH")
    key_id = os.environ.get("ASC_KEY_ID")
    issuer_id = os.environ.get("ASC_ISSUER_ID")
    bundle_id = os.environ.get("BUNDLE_ID", "cloud.hivra.app")

    if not key_path or not key_id or not issuer_id:
        print(
            "Usage: ASC_KEY_PATH=... ASC_KEY_ID=... ASC_ISSUER_ID=... python3 setup-asc-subscriptions.py",
            file=sys.stderr,
        )
        sys.exit(2)

    token = make_jwt(key_path, key_id, issuer_id)
    client = ASCClient(token)

    apps = client.request(
        "GET", f"/v1/apps?filter[bundleId]={urllib.parse.quote(bundle_id)}"
    )
    if not apps.get("data"):
        print(
            f"ERROR: No App Store Connect app found for bundleId={bundle_id}. "
            "Create the app record once in App Store Connect, then re-run this script.",
            file=sys.stderr,
        )
        sys.exit(1)

    app = apps["data"][0]
    app_id = app["id"]
    app_name = app["attributes"].get("name")
    print(f"[ok] Found ASC app '{app_name}' (APPLE_APP_APPLE_ID={app_id})")

    territory_ids = fetch_all_territories(client)
    print(f"[ok] Loaded {len(territory_ids)} App Store territories")

    group_id = ensure_group(client, app_id)
    results = {}
    for plan in PLANS:
        results[plan["productId"]] = ensure_subscription(
            client, group_id, plan, territory_ids
        )

    print(
        json.dumps(
            {
                "appleAppAppleId": app_id,
                "bundleId": bundle_id,
                "subscriptionGroupId": group_id,
                "subscriptions": results,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()

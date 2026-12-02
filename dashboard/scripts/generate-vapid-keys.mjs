#!/usr/bin/env node
/**
 * Generate a fresh P-256 VAPID keypair for Hivra PWA Web Push notifications.
 * Output is ready to paste into Vercel environment variables.
 * Never commit the private key.
 */
import crypto from "node:crypto";

const ecdh = crypto.createECDH("prime256v1");
ecdh.generateKeys();

const publicKey = ecdh.getPublicKey().toString("base64url");
const privateKey = ecdh.getPrivateKey().toString("base64url");

console.log("# Add these to Vercel (Canary & Production) environment variables:");
console.log(`WEB_PUSH_VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`WEB_PUSH_VAPID_PRIVATE_KEY=${privateKey}`);
console.log("WEB_PUSH_VAPID_SUBJECT=mailto:support@hivra.cloud");

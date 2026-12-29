import { createProviderRegistry } from "../driver.mjs";
import { createAwsDriver } from "./aws.mjs";
import { createDigitalOceanDriver } from "./digitalocean.mjs";
import { createGcpDriver } from "./gcp.mjs";
import { createHetznerDriver } from "./hetzner.mjs";
import { createHivraCloudDriver } from "./hivra-cloud.mjs";
import { createProxmoxDriver } from "./proxmox.mjs";

export {
  createAwsDriver,
  createDigitalOceanDriver,
  createGcpDriver,
  createHetznerDriver,
  createHivraCloudDriver,
  createProxmoxDriver,
};
export * from "./http.mjs";

export function createDefaultProviderRegistry(configs = {}) {
  return createProviderRegistry([
    createHetznerDriver(configs.hetzner),
    createAwsDriver(configs.aws),
    createGcpDriver(configs.gcp),
    createDigitalOceanDriver(configs.digitalocean),
    createProxmoxDriver(configs.proxmox),
    createHivraCloudDriver(configs["hivra-cloud"] || configs.hivraCloud),
  ]);
}

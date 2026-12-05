export interface DemoHostRecord {
  id: string;
  name: string;
  platform: "darwin" | "linux";
  status: "online" | "offline";
  cpus: number;
  memoryGb: number;
  gpuName: string | null;
  localModels: string[];
  postureGrade: "A" | "B" | "C";
}

export function buildDemoFleetSnapshot(): { hosts: DemoHostRecord[]; generatedAt: string } {
  return {
    generatedAt: new Date().toISOString(),
    hosts: [
      {
        id: "demo-studio-mac",
        name: "home-mac-studio",
        platform: "darwin",
        status: "online",
        cpus: 12,
        memoryGb: 64,
        gpuName: "Apple M2 Max (38-core)",
        localModels: ["qwen2.5-coder:32b", "llama3.3:70b-q4"],
        postureGrade: "A",
      },
      {
        id: "demo-proxmox-node",
        name: "lab-proxmox-01",
        platform: "linux",
        status: "online",
        cpus: 16,
        memoryGb: 64,
        gpuName: null,
        localModels: [],
        postureGrade: "A",
      },
    ],
  };
}

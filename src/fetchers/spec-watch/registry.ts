export type SpecKind = "eip" | "tc39" | "browser";

export type SpecSource = {
  id: string;
  name: string;
  kind: SpecKind;
  depSignals: string[];
  langSignals: string[];
  githubRepo: string | null;
};

export const SPEC_SOURCES: SpecSource[] = [
  {
    id: "ercs",
    name: "Ethereum ERCs",
    kind: "eip",
    depSignals: ["ethers", "viem", "wagmi", "@wagmi/core", "@wagmi/connectors", "@openzeppelin/contracts", "web3"],
    langSignals: ["solidity"],
    githubRepo: "ethereum/ERCs",
  },
  {
    id: "eips",
    name: "Ethereum EIPs",
    kind: "eip",
    depSignals: ["ethers", "viem", "wagmi", "@wagmi/core", "@solana/web3.js", "web3", "hardhat", "@nomicfoundation/hardhat-toolbox"],
    langSignals: ["solidity"],
    githubRepo: "ethereum/EIPs",
  },
  {
    id: "tc39",
    name: "TC39 (JS language proposals)",
    kind: "tc39",
    depSignals: ["typescript", "react", "next", "vite", "@types/node", "esbuild", "tsx"],
    langSignals: ["javascript", "typescript"],
    githubRepo: "tc39/proposals",
  },
  {
    id: "chrome-status",
    name: "Chrome Platform Status",
    kind: "browser",
    depSignals: ["react", "next", "vite", "@types/react", "react-dom", "tailwindcss", "vue", "svelte"],
    langSignals: ["javascript", "typescript"],
    githubRepo: null,
  },
];

const allDepSignals = new Set<string>();
for (const s of SPEC_SOURCES) for (const d of s.depSignals) allDepSignals.add(d.toLowerCase());

export function specSourcesForDeps(deps: Set<string>): SpecSource[] {
  if (deps.size === 0) return [];
  const out: SpecSource[] = [];
  for (const s of SPEC_SOURCES) {
    if (s.depSignals.some((d) => deps.has(d.toLowerCase()))) out.push(s);
  }
  return out;
}

export function hasAnySpecStake(deps: Set<string>): boolean {
  for (const d of deps) if (allDepSignals.has(d)) return true;
  return false;
}

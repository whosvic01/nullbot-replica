// Generic direct contract mint — for non-SeaDrop drops. You supply the mint
// function's signature fragment (from the verified contract ABI on Etherscan,
// e.g. "mint(uint256)", "publicMint(uint256,bytes32[])", "claim(address,uint256)")
// and the argument values; quantity/price are wired in by the job config.
import { Interface } from "ethers";

export function buildContractMint({ contract, fragment, args, pricePerMint, quantity }) {
  const iface = new Interface([`function ${fragment} payable`]);
  const fnName = fragment.slice(0, fragment.indexOf("("));
  const data = iface.encodeFunctionData(fnName, args);
  return { to: contract, data, value: BigInt(pricePerMint) * BigInt(quantity) };
}

// Probe a contract for its mint price where a common view exists; returns null
// when the contract exposes none of the usual getters (price then must be
// supplied in the job config and is enforced by a preflight eth_call).
export async function probePrice(provider, contract) {
  const candidates = [
    "function mintPrice() view returns (uint256)",
    "function price() view returns (uint256)",
    "function cost() view returns (uint256)",
    "function publicMintPrice() view returns (uint256)",
  ];
  const { Contract } = await import("ethers");
  for (const frag of candidates) {
    try {
      const c = new Contract(contract, [frag], provider);
      const name = frag.slice(9, frag.indexOf("("));
      return { getter: name, price: await c[name]() };
    } catch { /* try next */ }
  }
  return null;
}

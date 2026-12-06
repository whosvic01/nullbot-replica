// SeaDrop (OpenSea drops) — built from the public ProjectOpenSea/seadrop spec.
// The tx goes TO the SeaDrop contract, never to the NFT contract or the
// OpenSea website. Prices are always read on-chain via getPublicDrop — the
// OpenSea UI is never trusted for price or timing.
import { Contract, Interface, ZeroAddress, keccak256, AbiCoder } from "ethers";

export const SEADROP_ABI = [
  "function mintPublic(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity) payable",
  "function mintAllowList(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity, tuple(uint256 mintPrice, uint256 maxTotalMintableByWallet, uint256 startTime, uint256 endTime, uint256 dropStageIndex, uint256 maxTokenSupplyForStage, uint256 feeBps, bool restrictFeeRecipients) mintParams, bytes32[] proof) payable",
  "function mintSigned(address nftContract, address feeRecipient, address minterIfNotPayer, uint256 quantity, tuple(uint256 mintPrice, uint256 maxTotalMintableByWallet, uint256 startTime, uint256 endTime, uint256 dropStageIndex, uint256 maxTokenSupplyForStage, uint256 feeBps, bool restrictFeeRecipients) mintParams, uint256 salt, bytes signature) payable",
  "function getPublicDrop(address nftContract) view returns (tuple(uint80 mintPrice, uint48 startTime, uint48 endTime, uint16 maxTotalMintableByWallet, uint16 feeBps, bool restrictFeeRecipients))",
  "function getAllowListMerkleRoot(address nftContract) view returns (bytes32)",
  "function getAllowedFeeRecipients(address nftContract) view returns (address[])",
  "function getCreatorPayoutAddress(address nftContract) view returns (address)",
];

const iface = new Interface(SEADROP_ABI);

export function seadropContract(provider, seadropAddress) {
  return new Contract(seadropAddress, SEADROP_ABI, provider);
}

export async function readPublicDrop(provider, seadropAddress, nftContract) {
  const c = seadropContract(provider, seadropAddress);
  const d = await c.getPublicDrop(nftContract);
  return {
    mintPrice: d.mintPrice,
    startTime: Number(d.startTime),
    endTime: Number(d.endTime),
    maxPerWallet: Number(d.maxTotalMintableByWallet),
    feeBps: Number(d.feeBps),
    restrictFeeRecipients: d.restrictFeeRecipients,
  };
}

// FCFS / public phase. value = mintPrice * quantity, enforced by SeaDrop.
export function buildPublicMint({ seadrop, nftContract, feeRecipient, quantity, mintPrice }) {
  const data = iface.encodeFunctionData("mintPublic", [
    nftContract,
    feeRecipient,
    ZeroAddress, // minterIfNotPayer = 0 when the payer is the minter
    BigInt(quantity),
  ]);
  return { to: seadrop, data, value: mintPrice * BigInt(quantity) };
}

// GTD / allowlist phase (merkle-proof flavour). The MintParams must match the
// values the drop creator committed to in the merkle leaf — leaf is
// keccak256(abi.encode(minter, mintParams)) — or the proof will not verify.
export function buildAllowListMint({ seadrop, nftContract, feeRecipient, quantity, mintParams, proof }) {
  const data = iface.encodeFunctionData("mintAllowList", [
    nftContract,
    feeRecipient,
    ZeroAddress,
    BigInt(quantity),
    mintParams,
    proof,
  ]);
  return { to: seadrop, data, value: BigInt(mintParams.mintPrice) * BigInt(quantity) };
}

// The allowlist leaf for a minter + MintParams (for verifying a proof offline).
export function allowListLeaf(minter, mintParams) {
  const coder = AbiCoder.defaultAbiCoder();
  const encoded = coder.encode(
    ["address", "tuple(uint256,uint256,uint256,uint256,uint256,uint256,uint256,bool)"],
    [
      minter,
      [
        mintParams.mintPrice, mintParams.maxTotalMintableByWallet, mintParams.startTime,
        mintParams.endTime, mintParams.dropStageIndex, mintParams.maxTokenSupplyForStage,
        mintParams.feeBps, mintParams.restrictFeeRecipients,
      ],
    ]
  );
  return keccak256(encoded);
}

export const SELECTORS = {
  mintPublic: iface.getFunction("mintPublic").selector,
  mintAllowList: iface.getFunction("mintAllowList").selector,
  mintSigned: iface.getFunction("mintSigned").selector,
};

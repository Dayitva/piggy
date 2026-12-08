// Prints the addresses and gas balances the current network settings resolve to. Never prints keys.
import { formatEther } from "viem";
import { chainName, ownerKey, relayerKey } from "../src/config";
import { clients } from "../src/piggy";
for (const [label, k] of [["owner", ownerKey()], ["relayer", relayerKey()]] as const) {
  const { account, pub } = clients(k);
  console.log(`${chainName()} ${label}: ${account.address}  ${formatEther(await pub.getBalance({ address: account.address }))} ETH  (chain id ${await pub.getChainId()})`);
}

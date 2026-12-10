import { createAdsExchangeServer } from "./server.mjs";

const port = Number.parseInt(process.env.QUANT_ADS_PORT || "4321", 10);
const host = process.env.QUANT_ADS_BIND || "127.0.0.1";

const { server } = createAdsExchangeServer();
server.listen(port, host, () => {
  console.log(`[quant-ads] ads-exchange listening on http://${host}:${port}`);
});

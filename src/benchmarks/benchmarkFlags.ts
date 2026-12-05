import type { BenchmarkCountryCode } from "./benchmarkCreatorCountries";
import ae from "./flags/ae.svg";
import ca from "./flags/ca.svg";
import ch from "./flags/ch.svg";
import cn from "./flags/cn.svg";
import es from "./flags/es.svg?no-inline";
import fr from "./flags/fr.svg";
import il from "./flags/il.svg";
import ind from "./flags/in.svg";
import kr from "./flags/kr.svg";
import sg from "./flags/sg.svg";
import us from "./flags/us.svg";

// The 4:3 artwork comes from flag-icons 7.6.0 (https://flagicons.lipis.dev/).
// Its notice is packaged from public/licenses/Flag-Icons-MIT.txt.
export const BENCHMARK_FLAGS: Record<BenchmarkCountryCode, string | null> = {
  AE: ae,
  CA: ca,
  CH: ch,
  CN: cn,
  ES: es,
  FR: fr,
  IL: il,
  IN: ind,
  KR: kr,
  SG: sg,
  US: us,
  ZZ: null,
};

'use strict';
// 受信した局の無線機・ソフトの名前を、パケットから見分ける (APRS の宛先欄 TOCALL と、Mic-E の末尾の記号を使う)。
// 内蔵の一覧は、APRS Foundation の aprs-deviceid (https://github.com/aprsorg/aprs-deviceid, Hessu OH7LZB 管理, CC BY-SA 2.0) をもとに作っています。
// 新しい機種は、Settings の Device List で追加できます。

// 宛先欄 (TOCALL)。? は任意の1文字、* は残りすべて。先に書いたものが優先 (具体的なものが先)
const TOCALLS = [
  ['AP1WWX', 'TAPR T-238+'], ['AP2BIG', 'AselGate'], ['AP3GKD', 'Arduino Digipeater'], ['AP3VSS', 'Active APRS tracker'],
  ['AP9BBL', 'APRS Beacon Bot'], ['AP9UAG', 'NusaAPRS'], ['APAEP1', 'EIRUAPRSDIGIS&FV1'], ['APAGW', 'AGWtracker'],
  ['APAIOR', 'APRSPH net bot based on Ioreth'], ['APALGD', 'QRV73.com Digi APRS'], ['APALH1', 'Retevis Ailunce H1'],
  ['APALHA', 'Retevis Ailunce HA2'], ['APALOC', 'APRSlocus'], ['APAT16', 'AnyTone AT-D168UV'], ['APAT51', 'AnyTone AT-D578'],
  ['APAT81', 'AnyTone AT-D878'], ['APAT89', 'AnyTone AT-D890UV'], ['APATAR', 'ATA-R APRS Digipeater'], ['APAVR9', 'NOR AVRT9'],
  ['APAVT5', 'SainSonic AP510'], ['APB2MF', 'MF2APRS Radiosonde tracking tool'], ['APB730', 'Beacon 73'], ['APBBSX', 'XLC BBS'],
  ['APBCNF', 'BEACONFIRE'], ['APBOX0', 'APRSBox'], ['APBT50', 'BTECH UV-50 PRO Mobile'], ['APBT62', 'BTECH DMR 6x2'], ['APBT72', 'BTECH DA 7X2'],
  ['APBTUV', 'BTECH UV-PRO'], ['APCDS0', 'cell tracker'], ['APCLEY', 'EYTraker'], ['APCLEZ', 'Telit EZ10 GSM application'],
  ['APCLUB', 'Brazil APRS network'], ['APCLWX', 'EYWeather'], ['APCSMS', 'USNA Cosmos'], ['APCSS', 'AMSAT CubeSatSim CubeSat Simulator'],
  ['APCTLK', 'Codec2Talkie'], ['APCWP8', 'WinphoneAPRS'], ['APCZMO', 'CozmoAPRS'], ['APDAGW', 'NodeJS APRS WX'],
  ['APDDRW', 'Dynamic Mobile Multi-Band Tracker & Bidirectional iGate'], ['APDHUB', 'DMRHub'], ['APDLPW', 'UV-K1/K5 V3 APRS Messenger'],
  ['APDMPS', 'Douglas Pervine DMP APRS Simulator'], ['APDMRZ', 'Z3DMR'], ['APDP25', 'vk44.net Project 25 (P25)'], ['APDPRS', 'D-Star APDPRS'],
  ['APDRMO', 'APRSdroid Mod'], ['APE32I', 'Hiperion esp32idf_APRS'], ['APE3HC', 'ESP32-HAM-CLOCK'], ['APEASY', 'Easy APRS'],
  ['APECAN', 'Pecan Pico APRS Balloon Tracker'], ['APECWB', 'ecowitt-to-aprs-bridge'], ['APERHX', 'WX, Telemetry Scripts'],
  ['APERRB', 'APRS Backend for Errbot'], ['APERXQ', 'PE1RXQ APRS Tracker'], ['APESP1', 'APRS-ESP'], ['APESPG', 'ESP SmartBeacon APRS-IS Client'],
  ['APESPW', 'ESP Weather Station APRS-IS Client'], ['APETBT', 'TBTracker Balloon Telemetry Tracker'], ['APEXRE', 'DESMA Remus'],
  ['APEXRO', 'DESMA Romulus'], ['APFIAN', 'aprs.fi Android app'], ['APFLIP', '818 APRS Transceiver'], ['APFLPZ', 'Flipper Zero standalone beacon'],
  ['APFMLT', 'FMO-LITE (NFM Over Internet Lite Version)'], ['APFSYC', 'FSY Packet Console'], ['APGBLN', 'GoBalloon'],
  ['APGEMI', 'APRS multi I-Gate'], ['APGJJF', 'G7JJF APRS Client'], ['APGKEY', '9W2KEY iGate'], ['APGLDG', 'GoldenGate AREDN MeshChat gateway'],
  ['APHAMT', 'HamThings'], ['APHC01', 'HamTetra-CT HamTetra-Core'], ['APHMEY', 'APRS-IS Client for Athom Homey'],
  ['APHNAV', 'RO Design Co. HamNav Android Auto App'], ['APHPIA', 'Arduino APRS'], ['APHPIB', 'Python APRS Beacon'], ['APHPIW', 'Python APRS WX'],
  ['API282', 'Icom IC-2820'], ['API31', 'Icom IC-31'], ['API410', 'Icom IC-4100'], ['API51', 'Icom IC-51'], ['API510', 'Icom IC-5100'],
  ['API710', 'Icom IC-7100'], ['API80', 'Icom IC-80'], ['API880', 'Icom IC-880'], ['API910', 'Icom IC-9100'], ['API92', 'Icom IC-92'],
  ['API970', 'Icom IC-9700'], ['APIZCI', 'hymTR IZCI Tracker'], ['APJID2', 'D-Star APJID2'], ['APJMF1', 'AR-APRS'], ['APJMF2', 'AR-LORA'],
  ['APK003', 'Kenwood TH-D72'], ['APK004', 'Kenwood TH-D74'], ['APK005', 'Kenwood TH-D75'], ['APK103', 'Kenwood TM-D750'],
  ['APKHTW', 'Tempest Weather Bridge'], ['APKPGI', 'Kelly Page'], ['APKPPR', 'KP4PRA TNC'], ['APKRAM', 'kramstuff.com Ham Tracker'],
  ['APKSXI', 'KISAXI'], ['APKTY1', 'KISSTTY'], ['APKVPA', 'kv4p HT (Android)'], ['APKVPI', 'kv4p HT (iOS)'], ['APLAB0', 'LoRa Tracker Digipeater'],
  ['APLAB1', 'PicoTrack'], ['APLDAG', 'DAGA LoRa/APRS SOTA spotting'], ['APLDL1', 'LoRa Digipeater'], ['APLEST', 'ESP32 LoRa Tracker'],
  ['APLESW', 'ESP32 LoRa Weather Station'], ['APLETK', 'T-Echo'], ['APLHB9', 'SWISS-ARTG LoRa iGate RPI'], ['APLHT1', 'LoRa Gateway'],
  ['APLHT2', 'LoRa Tracker'], ['APLINK', 'AirLynx APRS'], ['APLJRA', 'APRS LoRa+ for Android'], ['APLJRT', 'APRS LoRa+'], ['APLPIK', 'LoRa APRS Pi'],
  ['APLULD', 'ESP32S3 UltimateLoRa iGate+Digi'], ['APLULT', 'ESP32S3 UltimateLoRa Tracker'], ['APLVGL', 'ESP32 LoRa Tracker LVGL-UI'],
  ['APLXY1', '2E0LXY LoRa APRS iGate'], ['APLYNX', 'AirLynx HAM'], ['APM5AP', 'M5APRS'], ['APMAIL', 'APRS Mailbox'],
  ['APMBL3', 'Mobilinkd LLC TNC3'], ['APMBL4', 'Mobilinkd LLC TNC4'], ['APMBLN', 'Mobilinkd LLC NucleoTNC'], ['APMI01', 'Microsat WX3in1'],
  ['APMI02', 'Microsat WXEth'], ['APMI03', 'Microsat PLXDigi'], ['APMI04', 'Microsat WX3in1 Mini'], ['APMI05', 'Microsat PLXTracker'],
  ['APMI06', 'Microsat WX3in1 Plus 2.0'], ['APMPAD', 'Multi-Purpose APRS Daemon'], ['APN102', 'APRSNow'], ['APNAVP', 'Navprise Ground Team'],
  ['APNCM', 'Net Control Manager'], ['APNETC', 'APRS.NET APRS-IS CLI'], ['APNIC4', 'BidaTrak'],
  ['APNIFC', 'National Interagency Fire Center Alerts'], ['APNK01', 'Kenwood TM-D700'], ['APNK02', 'Kenwood TM-D710'], ['APNK80', 'Kantronics KAM'], ['APNKMP', 'Kantronics KAM+'],
  ['APNKMX', 'Kantronics KAM-XL'], ['APNOCT', 'NOCT (Networked Off-grid Communications Terminal)'], ['APOBCN', 'OpenBeacon'], ['APOCSG', 'POCSAG'],
  ['APOCWA', 'aprsCW'], ['APODOT', 'Oregon Department of Transportion Traffic Alerts'], ['APOMTR', 'OZ-TRAK APRS Mobile Tracker'],
  ['APONEA', 'aprs.one Mobile app tracker'], ['APONET', 'aprs.one Hardware tracker'], ['APOPEN', 'OpenTNC'], ['APOPYT', 'NA7Q Messenger'],
  ['APOSAT', 'Open Source Satellite Gateway'], ['APOSB', 'SharkRF openSPOT3'], ['APOSB4', 'SharkRF openSPOT4'], ['APOSBM', 'SharkRF M1KE'],
  ['APOSMS', 'Open Source SMS Gateway'], ['APOVK5', 'UV-K5 TA1JS'], ['APPASP', 'FMO Passport'], ['APPC10', 'TA2WI Infrastructure & Mobile Devices'],
  ['APPRIS', 'Apprise APRS plugin'], ['APPRPV', 'APRS PropView'], ['APPYCM', 'Pycom Radio Controller'], ['APPYTT', 'PyttiAPRS'],
  ['APQRX', 'QRX - APRS Missed Message Mailbox'], ['APQUIZ', 'QUIZME APRS Quizmaster'], ['APR2MF', 'MF2wxAPRS Tinkerforge gateway'],
  ['APRAGT', 'APRS-Agent'], ['APRARX', 'radiosonde_auto_rx'], ['APRASP', 'RasPiAPRS'], ['APRCAC', 'APRScaching'], ['APREAL', 'Real Packet'],
  ['APREST', 'cwop.rest HTTP - TCP CWOP Packet Submission'], ['APRFGB', 'RF.Guru APRS LoRa Pager'], ['APRFGD', 'RF.Guru APRS Digipeater'],
  ['APRFGH', 'RF.Guru Hotspot'], ['APRFGI', 'RF.Guru LoRa APRS iGate'], ['APRFGL', 'RF.Guru Lora APRS Digipeater'],
  ['APRFGM', 'RF.Guru Mobile Radio'], ['APRFGP', 'RF.Guru Portable Radio'], ['APRFGR', 'RF.Guru Repeater'], ['APRFGT', 'RF.Guru LoRa APRS Tracker'],
  ['APRFGW', 'RF.Guru LoRa APRS Weather Station'], ['APRFTH', 'Treasure Hunt Service'], ['APRKEY', 'MYANET APRS Bot'], ['APRM20', 'M20 radiosonde'],
  ['APRNFW', 'RS41-NFW'], ['APRNOW', 'APRSNow'], ['APRPJB', '9M2PJU APRS BBS Bot'], ['APRPJC', '9M2PJU Malaysia Callsign Database Bot'],
  ['APRPJE', '9M2PJU APRS Echo and Signal Path Bot'], ['APRPJG', '9M2PJU APRS Riddle Game Bot'], ['APRPJH', '9M2PJU APRS Heat Bot'],
  ['APRPJL', '9M2PJU Bidirectional APRS To Email Bot'], ['APRPJM', 'APRSMY Net Bot'], ['APRPJS', '9M2PJU APRS Web Messenger'],
  ['APRPJT', '9M2PJU APRS to Telegram Bot'], ['APRPJU', '9M2PJU APRS Bot'], ['APRPJW', '9M2PJU APRS WX Bot'], ['APRRDZ', 'rdzTTGOsonde'],
  ['APRRES', 'xssfox APRS-RepeaterRescue'], ['APRTAC', 'ModernHam APRStac'], ['APRTSQ', 'APRST'], ['APRVCK', 'RS41-VCK'], ['APSAR', 'SARTrack'],
  ['APSC20', 'aprsc'], ['APSCOP', 'APRScope'], ['APSFLG', 'LoRa/APRS Gateway'], ['APSFRP', 'VHF/UHF Repeater'],
  ['APSFTL', 'LoRa/APRS Telemetry Reporter'], ['APSFWX', 'embedded Weather Station'], ['APSHRT', 'ShackRat'], ['APSIGK', 'Signal K APRS Plugin'],
  ['APSK63', 'APRS Messenger'], ['APSN01', 'iGateMini'], ['APSPOT', 'APRSpot'], ['APSTAR', 'AllStar Link LLC Asterisk/app_rpt'],
  ['APSTKA', 'AxelStack LLC APRS Connect (Android)'], ['APSTKB', 'AxelStack LLC APRS Connect (web)'], ['APSTKI', 'AxelStack LLC APRS Connect (iOS)'],
  ['APSTKL', 'AxelStack LLC APRS Connect (Linux)'], ['APSTKM', 'AxelStack LLC APRS Connect (macOS)'],
  ['APSTKW', 'AxelStack LLC APRS Connect (Windows)'], ['APSTPO', 'Satellite Tracking and Operations'], ['APSWIF', 'APRSSwift'],
  ['APTAAP', 'TA-APRS'], ['APTAIO', 'All In One R3 APRS Tracker'], ['APTCHE', 'TcheTracker, Tcheduino'], ['APTCMA', 'CAPI Tracker'],
  ['APTEMP', 'APRS-Tempest Weather Gateway'], ['APTGIK', 'APRS Melaka'], ['APTHUR', 'APRSThursday weekly event mapbot daemon'],
  ['APTKVB', 'Python APRS QTH and Weather-Station'], ['APTLVC', 'TR80 APRS Tracker'], ['APTNCS', 'tncstation'], ['APTSLA', 'tesla-aprs'],
  ['APUAGP', 'Python APRS UI'], ['APURSX', 'UPRSx'], ['APUSKM', 'USKM'], ['APVCTR', 'APRS Vector'], ['APWFD2', 'Whiskey Fox Digi (TAPR TNC2)'],
  ['APWFDP', 'Whiskey Fox Digi (AEA PK-88)'], ['APWLNK', 'WX-Link'], ['APWOLF', 'APRSWolf'], ['APWXFW', 'WX2APRS forwarder'],
  ['APY01D', 'Yaesu FT1D'], ['APY02D', 'Yaesu FT2D'], ['APY05D', 'Yaesu FT5D'], ['APY200', 'Yaesu FTM-200D'], ['APY300', 'Yaesu FTM-300D'],
  ['APY310', 'Yaesu FTM-310D'], ['APY400', 'Yaesu FTM-400'], ['APY500', 'Yaesu FTM-500D'], ['APY510', 'Yaesu FTM-510D'], ['APYX01', 'Yaesu FTX-1'],
  ['APZ18', 'UIdigi'], ['APZ186', 'UIdigi'], ['APZ19', 'UIdigi'], ['APZ247', 'UPRS'], ['APZMAJ', 'DeLorme inReach Tracker'], ['APZMDR', 'HaMDR'],
  ['APZTKP', 'TrackPoint'], ['APZWKR', 'NetSked'], ['PSKAPR', 'PSKmail'], ['APAGW?', 'AGWtracker'], ['APANC?', 'APRS Net Central'],
  ['APAND?', 'APRSdroid'], ['APBPQ?', 'BPQ32'], ['APBSD?', 'hambsd.org HamBSD'], ['APCHP?', 'Digital Voice & APRS Software'],
  ['APCMD?', 'APRS Command'], ['APD5T?', 'Open Source DStarGateway'], ['APDNO?', 'APRSduino'], ['APDST?', 'dsTracker'],
  ['APE2A?', 'Email-2-APRS gateway'], ['APELK?', 'Balloon tracker'], ['APEML?', 'SP9MLI for WX, Telemetry'], ['APERS?', 'Runner tracking'],
  ['APFII?', 'aprs.fi iPhone/iPad app'], ['APFMN?', 'FM-Funknetz HS Dashboard'], ['APFMO?', 'FMO (NFM Over Internet)'],
  ['APGDT?', 'Graphic Data Terminal'], ['APGRW?', 'NW5W Graywolf'], ['APHAX?', 'SM2APRS SondeMonitor'], ['APHBL?', 'HBLink D-APRS Gateway'],
  ['APHH?', 'HamHud'], ['APHRM?', 'Meteo'], ['APHRT?', 'Telemetry'], ['APKDX?', 'LAHKHUANO APRS'], ['APKEY?', 'ESP8266 APRS'],
  ['APKJH?', 'TD-H9 BLE KISS'], ['APLDG?', 'LoRAIGate'], ['APLDH?', 'LoraTracker'], ['APLDI?', 'LoRa IGate/Digipeater'],
  ['APLDM?', 'LoRa Meteostation'], ['APLER?', 'TROY LoRa Tracker/iGate'], ['APLFG?', 'LoRa WX station'], ['APLFL?', 'LoRa/APRS Balloon'],
  ['APLFM?', 'FemtoAPRS'], ['APLHI?', 'LoRa IGate/Digipeater/Telemetry'], ['APLHM?', 'LoRa Meteostation'], ['APLIF?', 'TIF LORA APRS I-GATE'],
  ['APLIG?', 'LightAPRS Tracker'], ['APLLO?', 'HAB BOT'], ['APLLT?', 'LoRa Tracker'], ['APLP0?', 'fajne digi'],
  ['APLP1?', 'LORA/FSK/AFSK fajny tracker'], ['APLPS?', 'ESP-32 LoRa'], ['APLRF?', 'LoRa APRS'], ['APLRG?', 'ESP32 LoRa iGate'],
  ['APLRM?', 'ResQMesh'], ['APLRS?', 'ResQMesh'], ['APLRT?', 'ESP32 LoRa Tracker'], ['APLU0?', 'ESP32/SX12xx LoRa iGate / Digi'],
  ['APLU1?', 'ESP32/SX12xx LoRa Tracker'], ['APLZA?', 'LoRa'], ['APLZX?', 'LoRa-APRS'], ['APM2A?', 'Meshtastic to APRS (mesh2aprs)'],
  ['APMAA?', 'LA3MAA messaging projects'], ['APMBL?', 'Mobilinkd LLC'], ['APMDN?', 'Meridian APRS'], ['APMON?', 'APRS Balloon Tracker'],
  ['APN0A?', 'N0ARY Full Service Packet BBS'], ['APNEO?', 'chevybowtie nesdr-aprs-igate'], ['APNJS?', 'Web messaging service'],
  ['APNV0?', 'VP-Digi'], ['APNV1?', 'VP-Node'], ['APNV2?', 'VP-Tracker'], ['APOFA?', 'OffARO — Offline APRS Radio Operation'],
  ['APOG7?', 'OpenGD77'], ['APOLU?', 'AMSAT-LU Oscar'], ['APONE?', 'aprs.one'], ['APORT?', 'OpenRTX Contributors OpenRTX'], ['APOSB?', 'SharkRF'],
  ['APOSW?', 'SharkRF openSPOT2'], ['APOVU?', 'BeliefSat'], ['APPCO?', 'PicoAPRSTracker'], ['APPIC?', 'PicoAPRS'],
  ['APPRJ?', 'Traveler\'s ptFlex and ptSolar trackers'], ['APPRO?', 'PyTNC Pro'], ['APQCA?', 'ClassicAPRS'], ['APQTH?', 'QTH.app'],
  ['APRDF?', 'RadioFoundry firmware'], ['APRFG?', 'RF.Guru'], ['APRHH?', 'HamHud'], ['APRMI?', 'Island Magic Co. iPhone/iPad app'],
  ['APRPI?', 'Raspberry Pi APRS / Pico W APRS'], ['APRPR?', 'Teensy RPR TNC'], ['APRRF?', 'Tracker for RRF'], ['APRRT?', 'RPC Electronics RTrak'],
  ['APSDA?', 'APSD Developers APSD'], ['APSDR?', 'sdr-control'], ['APSIK?', 'SiKA APRS Suite'], ['APSMS?', 'Paul Dufresne SMS gateway'],
  ['APSRF?', 'SoftRF Ham Edition'], ['APSTM?', 'Balloon tracker'], ['APSVX?', 'SvxLink'], ['APTKJ?', 'ATTiny APRS Tracker'],
  ['APTNG?', 'Tango Tracker'], ['APTPN?', 'TARPN Packet Node Tracker'], ['APTUR?', 'Türkiye\'nin APRS Uygulaması'],
  ['APUDR?', 'NW Digital Radio UDR'], ['APVOX?', 'VoxLink'], ['APW2W?', 'WiresX2Web Software'], ['APWEE?', 'WeeWX Weather Software'],
  ['APWFD?', 'Whiskey Fox Digi'], ['APWHE?', 'WX-Helios'], ['APWXS?', 'aprs-weather-submit'], ['AP4R??', 'APRS4R'], ['APAF??', 'AFilter'],
  ['APAG??', 'AGate'], ['APAH??', 'AHub'], ['APAM??', 'Altus Metrum AltOS'], ['APAR??', 'Arctic Tracker'], ['APAT??', 'AnyTone'],
  ['APAW??', 'AGWPE'], ['APAX??', 'AFilterX'], ['APBK??', 'Bravo Tracker'], ['APBL??', 'BigRedBee BeeLine GPS'], ['APBM??', 'BrandMeister DMR'],
  ['APCN??', 'carNET'], ['APDF??', 'Automatic DF units'], ['APDG??', 'ircDDB Gateway'], ['APDI??', 'DIXPRS'], ['APDR??', 'APRSdroid'],
  ['APDS??', 'dsDIGI'], ['APDT??', 'APRStouch Tone (DTMF)'], ['APDU??', 'U2APRS'], ['APDV??', 'SSTV with APRS'], ['APDW??', 'Dire Wolf'],
  ['APEP??', 'LoRa WX station'], ['APFG??', 'Flood Gage'], ['APFI??', 'aprs.fi'], ['APGO??', 'APRS-Go'], ['APHK??', 'Digipeater/tracker'],
  ['APHT??', 'HMTracker'], ['APHW??', 'HamWAN'], ['APIC??', 'PICiGATE'], ['APIE??', 'PiAPRS'], ['APIN??', 'PinPoint'], ['APJ8??', 'JS8Call'],
  ['APJA??', 'JavAPRS'], ['APJE??', 'JeAPRS'], ['APJI??', 'jAPRSIgate'], ['APJS??', 'javAPRSSrvr'], ['APJY??', 'YAAC'], ['APK0??', 'Kenwood TH-D7'],
  ['APK1??', 'Kenwood TM-D700'], ['APLC??', 'APRScube'], ['APLG??', 'LoRa Gateway/Digipeater'], ['APLO??', 'LoRa KISS TNC/Tracker'],
  ['APLS??', 'SARIMESH'], ['APLT??', 'LoRa Tracker'], ['APMG??', 'PiCrumbs and MiniGate'], ['APMI??', 'Microsat'], ['APMQ??', 'Ham Radio of Things'],
  ['APMT??', 'Micro APRS Tracker'], ['APN2??', 'NOSaprs for JNOS 2.0'], ['APN3??', 'Kantronics KPC-3'], ['APN9??', 'Kantronics KPC-9612'],
  ['APND??', 'DIGI_NED'], ['APNL??', 'dxlAPRS'], ['APNM??', 'MFJ TNC'], ['APNP??', 'PacComm TNC'], ['APNT??', 'TNT TNC as a digipeater'],
  ['APNU??', 'UIdigi'], ['APNW??', 'WX3in1'], ['APNX??', 'TNC-X'], ['APOA??', 'OpenAPRS app'], ['APOT??', 'Argent Data Systems OpenTracker'],
  ['APOZ??', 'KissOZ'], ['APP6??', 'APRSlib'], ['APPM??', 'rtl-sdr Python iGate'], ['APPS??', 'Polaric Server'], ['APPT??', 'KetaiTracker'],
  ['APR8??', 'APRSdos'], ['APRG??', 'aprsg'], ['APRX??', 'Aprx'], ['APSF??', 'embedded APRS devices'], ['APT2??', 'Byonics TinyTrak2'],
  ['APT3??', 'Byonics TinyTrak3'], ['APT4??', 'Byonics TinyTrak4'], ['APTB??', 'TinyAPRS'], ['APTR??', 'Motorola MotoTRBO'],
  ['APTW??', 'Byonics WXTrak'], ['APU1??', 'UI-View16'], ['APVE??', 'EchoLink'], ['APVM??', 'DRCC-DVM'], ['APVR??', 'IRLP'],
  ['APW9??', 'WX Katarina'], ['APWA??', 'APRSISCE'], ['APWM??', 'APRSISCE'], ['APWW??', 'APRSIS32'], ['APXR??', 'Xrouter'],
  ['APYS??', 'Python APRS'], ['APZG??', 'aprsg'], ['APC???', 'APRS/CE'], ['APD???', 'aprsd'], ['APE???', 'Telemetry devices'], ['API???', 'Icom'],
  ['APS???', 'APRS+SA'], ['APW???', 'Sproul Brothers WinAPRS'], ['APX???', 'Xastir'], ['AP???D', 'Painter Engineering uSmartDigi D-Gate'],
  ['AP???U', 'Painter Engineering uSmartDigi Digipeater'], ['APALH*', 'Retevis'], ['APBT*', 'BTECH'], ['APTT*', 'Byonics TinyTrak'],
  ['APU2*', 'UI-View32'],
  ['APZ*', '試験用 (Experimental)'],
];
// Mic-E の末尾2文字 (新しい方式)
const MICE = {
  '_ ': 'Yaesu VX-8', '_"': 'Yaesu FTM-350', '_#': 'Yaesu VX-8G', '_$': 'Yaesu FT1D', '_(': 'Yaesu FT2D', '_0': 'Yaesu FT3D', '_3': 'Yaesu FT5D',
  '_1': 'Yaesu FTM-300D', '_2': 'Yaesu FTM-200D', '_4': 'Yaesu FTM-500D', '_5': 'Yaesu FTM-510D', '_6': 'Yaesu FTX-1', '_7': 'Yaesu FTM-310D',
  '_)': 'Yaesu FTM-100D', '_%': 'Yaesu FTM-400DR', '(5': 'Anytone D578UV', '(8': 'Anytone D878UV', '|3': 'Byonics TinyTrak3',
  '|4': 'Byonics TinyTrak4', '^A': 'AxelStack LLC APRS Connect', '^L': 'ESP32 LoRa Tracker LVGL-UI', '^v': 'HinzTec anyfrog', '*v': 'KissOZ Tracker',
  '*9': 'NOR AVRT9', ':2': 'VP-Tracker', ' X': 'SainSonic AP510', '[1': 'APRSdroid',
};
// // Mic-E の先頭の記号 + 末尾の記号 (Kenwood の従来方式)
const LEGACY = { '>': [['=', 'Kenwood TH-D72'], ['^', 'Kenwood TH-D74'], ['&', 'Kenwood TH-D75']], ']': [['=', 'Kenwood TM-D710'], ['&', 'Kenwood TM-D750']] };
const LEGACY_BASE = { '>': 'Kenwood TH-D7', ']': 'Kenwood TM-D700' };

const wild = (pat, s) => { pat = String(pat).toUpperCase(); s = String(s).toUpperCase(); const star = pat.indexOf('*'); if (star >= 0) { pat = pat.slice(0, star); s = s.slice(0, star); } if (pat.length !== s.length) return false; for (let i = 0; i < pat.length; i++) if (pat[i] !== '?' && pat[i] !== s[i]) return false; return true; };

function micE(info) { // Mic-E なら、データの後ろの文字列を返す
  const s = String(info || '');
  return (s[0] === '`' || s[0] === "'") && s.length > 9 ? s.slice(9).replace(/[\r\n]+$/, '') : null;
}

// custom: [{ tocall, mice, name }]  tocall = 宛先欄 (? は任意の1文字) / mice = Mic-E の先頭か末尾の記号。どちらか一方でも、両方でもよい (両方のときは、どちらかに一致すれば、その名前にする)
function identify(dest, info, custom) {
  const cs = Array.isArray(custom) ? custom : [];
  const mc = micE(info);
  for (const c of cs) {
    if (!c || !c.name) continue;
    if (c.tocall && wild(c.tocall, dest)) return c.name;
    if (c.mice && mc && (mc.endsWith(c.mice) || mc.startsWith(c.mice))) return c.name;
  }
  if (mc) {
    const two = mc.slice(-2); if (MICE[two]) return MICE[two];
    const p = mc[0];
    if (LEGACY_BASE[p]) { const last = mc[mc.length - 1]; const hit = LEGACY[p].find(([sx]) => sx === last); return hit ? hit[1] : LEGACY_BASE[p]; }
    return '';
  }
  for (const [pat, name] of TOCALLS) if (wild(pat, dest)) return name;
  return '';
}
module.exports = { identify, wild };

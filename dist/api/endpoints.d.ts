export declare const Endpoint: {
    readonly BASE_URI: "https://iocare.iotsvc.coway.com/api/v1";
    readonly USER_INFO: "/com/my-info";
    readonly PLACES: "/com/places";
    readonly AIR: "/air/devices";
    readonly NOTICES: "/com/notices";
    readonly DEVICES: "/com/devices";
};
export declare const Parameter: {
    readonly TIMEZONE: "America/Kentucky/Louisville";
};
export declare const DeviceFlow: {
    readonly DISCOVERY_URL: "https://id.coway.com/r2/authorization/.well-known/openid-configuration";
    readonly SCOPE: "openid offline_access device";
    readonly GRANT_TYPE: "urn:ietf:params:oauth:grant-type:device_code";
    readonly DEVICE_NAME: "Homebridge Airmega";
};
export declare const DEVICE_FLOW_CLIENT_ID = "ha-plugin-hbai-prd-HQYQ2toI";
export declare const Header: {
    readonly DEFAULT_REGION: "NUS";
    readonly ACCEPT_LANG: "en";
    readonly COWAY_LANGUAGE: "en-US,en;q=0.9";
    readonly CONTENT_JSON: "application/json";
    readonly USER_AGENT: `homebridge-airmega-iocare/${string}`;
};
export declare const Attribute: {
    readonly POWER: "0001";
    readonly MODE: "0002";
    readonly FAN_SPEED: "0003";
    readonly LIGHT: "0007";
    readonly TIMER: "0008";
    readonly BUTTON_LOCK: "0024";
    readonly SMART_SENSITIVITY: "000A";
};
export declare const PowerValue: {
    readonly OFF: "0";
    readonly ON: "1";
};
export declare const ModeValue: {
    readonly AUTO: "1";
    readonly NIGHT: "2";
    readonly RAPID: "5";
    readonly ECO: "6";
};
export declare const LightMode: {
    readonly OFF: "0";
    readonly ON: "2";
};
export declare const StatusKey: {
    readonly PM10_GRADE: "000E";
    readonly PM25_GRADE: "002F";
};
export declare const SensorKey: {
    readonly PM25: "0001";
    readonly PM10: "0002";
    readonly PM25_IDX: "PM25_IDX";
    readonly PM10_IDX: "PM10_IDX";
    readonly PRE_FILTER_USED_PCT: "0011";
    readonly MAX2_FILTER_USED_PCT: "0012";
};
export declare const CATEGORY_NAME = "\uCCAD\uC815\uAE30";
export declare const ErrorMessage: {
    readonly BAD_TOKEN: "Unauthenticated (crypto/rsa: verification error)";
    readonly EXPIRED_TOKEN: "Unauthenticated (Token is expired)";
    readonly INVALID_REFRESH_TOKEN: "통합회원 토큰 갱신 오류 (error: invalid_grant)(error_desc: Invalid refresh token)";
};

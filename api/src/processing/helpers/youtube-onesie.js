import { base64ToU8 } from 'googlevideo/utils';
import {
    OnesieHeader,
    OnesieHeaderType,
    OnesieInnertubeRequest,
    OnesieInnertubeResponse,
    OnesieProxyStatus,
    OnesieRequest,
    UMPPartId,
} from 'googlevideo/protos';
import { CompositeBuffer, UmpReader } from 'googlevideo/ump';
import { Constants, HTTPClient, YT } from 'youtubei.js';

let _tvClientConfig = {
    nextRefresh: 0,
    data: null,
};

const getOnesieHotConfig = async (customFetch, force) => {
    if (!force && _tvClientConfig.nextRefresh > +new Date()) {
        return _tvClientConfig.data;
    }

    const fetchFn = customFetch ?? fetch;
    const response = await fetchFn("https://www.youtube.com/tv_config?action_get_config=true&client=lb4&theme=cl");
    if (!response.ok) {
        throw new Error(`Failed to fetch tv_config: ${response.status}`);
    }
    const text = await response.text();
    const tvConfig = JSON.parse(text.replace(/^\)\]\}'\s*/, ""));

    const { onesieHotConfig } = tvConfig.webPlayerContextConfig.WEB_PLAYER_CONTEXT_CONFIG_ID_LIVING_ROOM_WATCH;
    const data = {
        baseUrl: onesieHotConfig.baseUrl,
        clientKey: base64ToU8(onesieHotConfig.clientKey),
        encryptedClientKey: base64ToU8(onesieHotConfig.encryptedClientKey),
        onesieUstreamerConfig: base64ToU8(onesieHotConfig.onesieUstreamerConfig),
    };

    _tvClientConfig.nextRefresh = +new Date() + (onesieHotConfig.keyExpiresInSeconds - 30) * 1000;
    _tvClientConfig.data = data;

    return data;
};

const encryptRequest = async (clientKey, data) => {
    if (clientKey.length !== 32) {
        throw new Error('Invalid client key length');
    }

    const aesKeyData = clientKey.slice(0, 16);
    const hmacKeyData = clientKey.slice(16, 32);

    const iv = crypto.getRandomValues(new Uint8Array(16));

    const aesKey = await crypto.subtle.importKey(
        'raw',
        aesKeyData,
        { name: 'AES-CTR', length: 128 },
        false,
        ['encrypt']
    );

    const encrypted = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-CTR', counter: iv, length: 128 },
        aesKey,
        data
    ));

    const hmacKey = await crypto.subtle.importKey(
        'raw',
        hmacKeyData,
        { name: 'HMAC', hash: { name: 'SHA-256' } },
        false,
        ['sign']
    );

    const hmac = new Uint8Array(await crypto.subtle.sign(
        'HMAC',
        hmacKey,
        new Uint8Array([...encrypted, ...iv])
    ));

    return { encrypted, hmac, iv };
};

const encodeOnesieRequest = async (payload, customFetch, apiKey) => {
    const hotConfig = await getOnesieHotConfig(customFetch);

    const innertubeRequest = OnesieInnertubeRequest.encode({
        url: `https://youtubei.googleapis.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`,
        headers: Object.entries({
            "Content-Type": "application/json",
            "User-Agent": payload.context.client.userAgent,
            "X-Goog-Visitor-Id": payload.context.client.visitorData,
        }).map(([k, v]) => ({ name: k, value: v })),
        body: JSON.stringify(payload),
        proxiedByTrustedBandaid: true,
        skipResponseEncryption: true,
    }).finish();

    const encryptedRequest = await encryptRequest(hotConfig.clientKey, innertubeRequest);

    const onesieRequest = OnesieRequest.encode({
        urls: [],
        innertubeRequest: {
            encryptedOnesieInnertubeRequest: encryptedRequest.encrypted,
            hmac: encryptedRequest.hmac,
            iv: encryptedRequest.iv,
            encryptedClientKey: hotConfig.encryptedClientKey,
            serializeResponseAsJson: true,
            useJsonformatterToParsePlayerResponse: false,
        },
        streamerContext: {
            sabrContexts: [],
            unsentSabrContexts: [],
            poToken: undefined,
            playbackCookie: undefined,
            clientInfo: {
                clientName: Constants.CLIENT_NAME_IDS[payload.context.client.clientName],
                clientVersion: payload.context.client.clientVersion,
            },
        },
        bufferedRanges: [],
        onesieUstreamerConfig: hotConfig.onesieUstreamerConfig,
    }).finish();

    return {
        onesieRequest,
        baseUrl: hotConfig.baseUrl,
    };
};

const concatChunks = (composite) => {
    if (composite.chunks.length === 1) {
        return composite.chunks[0];
    }
    return Buffer.concat(composite.chunks);
};

const readVideoInfoFromUmp = (buffer) => {
    const ump = new UmpReader(new CompositeBuffer([new Uint8Array(buffer)]));

    let playerResponseUmp;
    ump.read(part => {
        if (part.type == UMPPartId.ONESIE_HEADER) {
            const header = OnesieHeader.decode(concatChunks(part.data));
            if (header.type == OnesieHeaderType.ONESIE_PLAYER_RESPONSE) {
                playerResponseUmp = { header };
            }
        } else if (part.type == UMPPartId.ONESIE_DATA) {
            if (playerResponseUmp && !playerResponseUmp.data) {
                playerResponseUmp.data = OnesieInnertubeResponse.decode(concatChunks(part.data));
            }
        }
    });

    if (!playerResponseUmp?.data) return null;
    if (playerResponseUmp.data.onesieProxyStatus !== OnesieProxyStatus.OK) {
        throw new Error(`Onesie proxy status was not ok: ${playerResponseUmp.data.onesieProxyStatus}`);
    }

    const asText = new TextDecoder().decode(playerResponseUmp.data.body);
    const asJson = JSON.parse(asText);

    return new YT.VideoInfo([{
        data: asJson,
        status_code: playerResponseUmp.data.httpStatus,
        success: true,
    }]);
};

const encodeVideoId = (videoId) => {
    return Array.from(base64ToU8(videoId))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
};

const adjustPayload = (yt, payload) => {
    delete payload.parse;

    return new Promise((res, rej) => {
        const http = new HTTPClient(yt.session, yt.session.cookie, async (_, { body }) => {
            const parsedData = JSON.parse(body);
            res(parsedData);
            return Response.json({});
        });
        http.fetch(Constants.URLS.API.PRODUCTION_1 + yt.session.api_version, {
            body: JSON.stringify({
                context: yt.session.context,
                ...payload,
            }),
            headers: {
                "Content-Type": "application/json",
            },
            method: "POST",
        }).catch(rej);
    });
};

export const getBasicInfo = async (yt, payload) => {
    payload = await adjustPayload(yt, payload);

    const customFetch = yt.session.http.fetch_function;
    const { onesieRequest, baseUrl } = await encodeOnesieRequest(payload, customFetch, yt.session.api_key);
    const encodedVideoId = encodeVideoId(payload.videoId);

    let gvUrl;
    for (let i = 0; i < 10; i++) {
        const redirectorResponse = await customFetch(
            `https://redirector.googlevideo.com${baseUrl}&id=${encodedVideoId}&cmo:sensitive_content=yes&opr=1&osts=0&por=1&rn=0`,
            { redirect: 'manual' }
        );
        gvUrl = redirectorResponse.headers.get("location");
        await redirectorResponse.body?.cancel().catch(() => {});

        if (gvUrl) break;
    }

    if (!gvUrl) {
        throw new Error("Unable to get redirector url");
    }

    const initResponse = await customFetch(gvUrl, {
        method: "POST",
        headers: {
            "accept": "*/*",
            "content-type": "application/octet-stream",
        },
        referrer: "https://www.youtube.com/",
        body: onesieRequest,
    });

    const initResponseBuffer = await initResponse.arrayBuffer();
    return readVideoInfoFromUmp(initResponseBuffer);
};

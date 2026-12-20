import satori from "satori";
import { SITE } from "@/config";
import loadGoogleFonts from "../loadGoogleFont";

const siteHost = new URL(SITE.website).hostname;

export default async () => {
  return satori(
    {
      type: "div",
      props: {
        style: {
          background: "#161616",
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        },
        children: [
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                boxSizing: "border-box",
                top: "-1px",
                right: "-1px",
                border: "2px solid #2A2A2A",
                background: "#111111",
                borderRadius: "12px",
                display: "flex",
                justifyContent: "center",
                margin: "2.5rem",
                width: "88%",
                height: "80%",
              },
            },
          },
          {
            type: "div",
            props: {
              style: {
                position: "relative",
                boxSizing: "border-box",
                border: "2px solid #2A2A2A",
                background: "#111111",
                borderRadius: "12px",
                display: "flex",
                justifyContent: "center",
                margin: "2rem",
                padding: "56px 64px",
                width: "88%",
                height: "80%",
              },
              children: {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    width: "100%",
                    height: "100%",
                  },
                  children: [
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          flexDirection: "column",
                          justifyContent: "center",
                          alignItems: "center",
                          height: "90%",
                          maxHeight: "90%",
                          overflow: "hidden",
                          textAlign: "center",
                        },
                        children: [
                          {
                            type: "div",
                            props: {
                              style: {
                                width: "72px",
                                height: "6px",
                                background: "#DC143C",
                                borderRadius: "3px",
                                marginBottom: "32px",
                              },
                            },
                          },
                          {
                            type: "p",
                            props: {
                              style: {
                                margin: "0",
                                fontSize: 72,
                                fontWeight: "bold",
                                color: "#F2F2F0",
                              },
                              children: SITE.title,
                            },
                          },
                          {
                            type: "p",
                            props: {
                              style: {
                                margin: "16px 0 0 0",
                                fontSize: 28,
                                color: "#A8A8A4",
                              },
                              children: SITE.desc,
                            },
                          },
                        ],
                      },
                    },
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          justifyContent: "flex-end",
                          width: "100%",
                          fontSize: 26,
                          color: "#A8A8A4",
                        },
                        children: {
                          type: "span",
                          props: {
                            style: {
                              overflow: "hidden",
                              fontWeight: "bold",
                              color: "#F2F2F0",
                            },
                            children: [
                              siteHost,
                              {
                                type: "span",
                                props: {
                                  style: { color: "#DC143C" },
                                  children: ".",
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
    {
      width: 1200,
      height: 630,
      embedFont: true,
      fonts: await loadGoogleFonts(SITE.title + SITE.desc + siteHost + "."),
    }
  );
};

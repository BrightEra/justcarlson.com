import satori from "satori";
import { SITE } from "@/config";
import loadGoogleFonts from "../loadGoogleFont";

/**
 * Open Graph Image Template for Blog Posts
 *
 * Generates Charcoal Signal social preview cards for blog posts.
 */

const siteHost = new URL(SITE.website).hostname;

export default async (post) => {
  const author = post.data.author;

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
                          maxHeight: "80%",
                          overflow: "hidden",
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
                              },
                            },
                          },
                          {
                            type: "p",
                            props: {
                              style: {
                                // Satori applies browser margins to <p>; set them explicitly.
                                margin: "28px 0 0 0",
                                fontSize: 68,
                                lineHeight: "1.12",
                                fontWeight: "bold",
                                color: "#F2F2F0",
                                overflow: "hidden",
                              },
                              children: post.data.title,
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
                          justifyContent: "space-between",
                          alignItems: "center",
                          width: "100%",
                          fontSize: 26,
                          color: "#A8A8A4",
                        },
                        children: [
                          {
                            type: "span",
                            props: {
                              children: [
                                "by ",
                                {
                                  type: "span",
                                  props: {
                                    style: {
                                      overflow: "hidden",
                                      fontWeight: "bold",
                                      color: "#F2F2F0",
                                    },
                                    children: author,
                                  },
                                },
                              ],
                            },
                          },
                          {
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
                        ],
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
      fonts: await loadGoogleFonts(post.data.title + author + siteHost + "by."),
    }
  );
};

import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools'/'pixel-bars'))
import econ_ocr as ocr

def hits():
    return [dict(side=side,y0=1157+58*i,xc=100,total=100*i,conf=.9)
            for side in ('blue','red') for i in range(5)]

class Rows(unittest.TestCase):
    def test_missed_middle(self):
        a=hits()
        del a[2]
        self.assertEqual([r['rowIndex'] for r in ocr.assign_rows(a,1440) if r['side']=='blue'],[0,1,3,4])

    def test_partial_frame_needs_recent_grid(self):
        a=hits()
        partial=[a[i] for i in [1,4,6,9]]
        self.assertEqual(ocr.assign_rows(partial,1440),[])
        grid={}
        ocr.assign_rows(a,1440,grid,10)
        self.assertEqual([r['rowIndex'] for r in ocr.assign_rows(partial,1440,grid,11)],[1,4,1,4])
        self.assertEqual(ocr.assign_rows(partial,1440,grid,17),[])
        self.assertEqual(ocr.assign_rows(partial,1080,grid,11),[])

    def test_duplicate_and_irregular(self):
        a=hits()
        self.assertEqual(len(ocr.assign_rows(a+[a[0]],1440)),9)
        a[2]['y0']+=25
        a[7]['y0']+=25
        self.assertEqual(ocr.assign_rows(a,1440),[])


class NativePanel(unittest.TestCase):
    def test_gap_and_shield(self):
        import hp_bars as hp
        import numpy as np
        a=np.array([1,1,0,1,1,0,0,1,1],dtype=bool)
        self.assertEqual(hp.bridge_gap(a.copy()).tolist(),[1,1,1,1,1,0,0,1,1])
        self.assertTrue(np.array_equal(a,hp.bridge_gap(a.copy(),~a)))

    def test_burst(self):
        import hp_bars as hp
        ema=hp.Ema()
        ema.smooth('hp',100,0)
        self.assertEqual(ema.smooth('hp',42,.1),42)
        self.assertTrue(42 < ema.smooth('hp',44,.2) < 44)
        self.assertEqual(ema.smooth('hp',0,.3),0)

    def test_empty_panel(self):
        import numpy as np
        self.assertEqual(ocr.read_cs(np.zeros((1080,1920,3),dtype=np.uint8)),[])

    def test_local_native_screens(self):
        from PIL import Image
        import numpy as np
        import hp_bars as hp
        folder=Path(__file__).resolve().parents[1]/'.tmp'
        cases={'econ/bottom_strip':[26,16,32,19,10,33,32,28,30,7],
               'replay-once':[37,42,65,48,13,73,54,56,62,14],
               'pixel-bars-calib':[109,96,155,136,33,170,133,134,129,24],
               'pixel-bars-calib2':[126,127,162,160,34,189,164,160,155,27]}
        for name,expected in cases.items():
            file=folder/(name+'.png')
            if not file.exists():
                self.skipTest('local native screenshots unavailable')
            im=Image.open(file).convert('RGB')
            frame=np.zeros((1440,2560,3),dtype=np.uint8)
            frame[-im.height:]=np.asarray(im)
            if im.height==1440:
                self.assertEqual(len(hp.detect_geometry(frame)),10)
            else:
                self.assertEqual([x['totalGold'] for x in ocr.parse_frame(frame)],
                                 [1457,2582,2031,1716,1418,1987,1895,1919,1519,1254])
            self.assertEqual([p['cs'] for p in ocr.read_cs(frame)],expected)
            small=np.asarray(Image.fromarray(frame).resize((1920,1080)))
            for p in ocr.read_cs(small):
                self.assertEqual(p['cs'],expected[p['rowIndex']+(5 if p['side']=='red' else 0)])


    def test_calibration_size(self):
        import tempfile
        from unittest.mock import patch
        import hp_bars as hp
        with tempfile.TemporaryDirectory() as folder, patch.object(hp,'CALIB_DIR',folder), patch.object(hp,'CALIB_PATH',str(Path(folder)/'grid.json')):
            hp.save_calib([{'rowIndex':1}],(1440,2560,3))
            self.assertIsNone(hp.load_calib((1080,1920,3)))
            self.assertEqual(hp.load_calib((1440,2560,3)),[{'rowIndex':1}])

    def test_scaled_panel_grid(self):
        import numpy as np
        for w,h,zoom in [(1280,720,1),(3440,1440,1),(1920,1200,.8),(1440,1080,1.15)]:
            frame=np.zeros((h,w,3),dtype=np.uint8)
            scale=h/1440*zoom
            for dx in [-85,102]:
                for i in range(5):
                    x=round(w/2+dx*scale)
                    y=round(h-(274-58*i)*scale)
                    frame[y-round(9*scale):y+round(9*scale),x-3:x+3]=[240,220,90]
            result=ocr.panel_grid(frame)
            self.assertIsNotNone(result)
            self.assertAlmostEqual(result[0],scale,delta=.02)
            self.assertEqual(ocr.read_cs(frame,result),[])


    def test_scaled_bars_ignore_outline(self):
        import numpy as np
        import hp_bars as hp
        strip=np.full((5,30,3),19,dtype=np.uint8)
        strip[[0,3,4],:]=[0,150,200]
        strip[1:3,:6]=[33,101,222]
        self.assertEqual(hp.read_resource(strip,(0,29,0,4))[0],20)
        strip[:]=19
        strip[:,1:12]=[25,165,25]
        self.assertEqual(hp.read_hp(strip,(0,29,0,4))[0],40)

if __name__=='__main__':
    unittest.main()
